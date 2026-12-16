import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildModelsConfig,
  buildPiAllowedTools,
  buildPiMcpFile,
  evaluatePiToolPolicy,
  isPiExternalMcpTool,
  mapPiAssistantDeltaEvent,
} from "./pi-rpc.ts";
import {
  DEFAULT_PI_MAX_RETRIES,
  MAX_OUTPUT_CONTINUATIONS,
  buildPiSettingsJson,
  isRetryablePiError,
  isTruncatedStopReason,
} from "./pi-rpc-config.ts";

test("Pi tool policy: plan/ask deny all tools; readonly denies write/unsafe shell and allows safe reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-pi-policy-"));
  try {
    const planRead = evaluatePiToolPolicy({
      mode: "plan",
      workspace: dir,
      toolName: "read",
      input: { path: "README.md" },
    });
    assert.equal(planRead.action, "deny");

    const askShell = evaluatePiToolPolicy({
      mode: "ask",
      workspace: dir,
      toolName: "bash",
      input: { command: "git status" },
    });
    assert.equal(askShell.action, "deny");

    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "index.ts"), "");
    writeFileSync(join(dir, ".env"), "");
    const roSafeRead = evaluatePiToolPolicy({
      mode: "execute",
      readonly: true,
      workspace: dir,
      toolName: "read",
      input: { path: "src/index.ts" },
    });
    assert.equal(roSafeRead.action, "allow");
    assert.equal(evaluatePiToolPolicy({ readonly: true, workspace: dir, toolName: "read", input: { path: ".env" } }).action, "deny");

    const roSafeShell = evaluatePiToolPolicy({
      mode: "execute",
      readonly: true,
      workspace: dir,
      toolName: "bash",
      input: { command: "git status --short" },
    });
    assert.equal(roSafeShell.action, "allow");

    const roWrite = evaluatePiToolPolicy({
      mode: "execute",
      readonly: true,
      workspace: dir,
      toolName: "edit",
      input: { path: "src/index.ts" },
    });
    assert.equal(roWrite.action, "deny");

    const roUnsafeShell = evaluatePiToolPolicy({
      mode: "execute",
      readonly: true,
      workspace: dir,
      toolName: "bash",
      input: { command: "rm -rf src" },
    });
    assert.equal(roUnsafeShell.action, "deny");

    const execEdit = evaluatePiToolPolicy({
      mode: "execute",
      readonly: false,
      workspace: dir,
      toolName: "edit",
      input: { path: "src/index.ts" },
    });
    assert.equal(execEdit.action, "ask");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pi tool policy: external MCP connector tools ask in execute mode and deny in readonly/plan/ask", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-pi-mcp-policy-"));
  try {
    assert.equal(isPiExternalMcpTool("mcp__docs__search"), true);
    assert.equal(isPiExternalMcpTool("read_mcp_resource"), true);
    assert.equal(isPiExternalMcpTool("read"), false);

    assert.equal(evaluatePiToolPolicy({ mode: "plan", workspace: dir, toolName: "mcp__docs__search", input: {} }).action, "deny");
    assert.equal(evaluatePiToolPolicy({ mode: "ask", workspace: dir, toolName: "mcp__docs__search", input: {} }).action, "deny");
    assert.equal(evaluatePiToolPolicy({ mode: "execute", readonly: true, workspace: dir, toolName: "mcp__docs__search", input: {} }).action, "deny");

    const decision = evaluatePiToolPolicy({ mode: "execute", readonly: false, workspace: dir, toolName: "mcp__docs__search", input: {} });
    assert.equal(decision.action, "ask");
    if (decision.action === "ask") {
      assert.equal(decision.isConnector, true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Item 04: Pi buildModelsConfig honors explicit contextWindow and conservative default instead of hardcoded 128000", () => {
  const baseProfile = {
    profileId: "p1",
    label: "Test",
    protocol: "openai-compatible" as const,
    baseUrl: "https://api.example.com",
    apiKey: "secret",
    modelId: "m1",
  };
  const explicitCfg = JSON.parse(buildModelsConfig({
    turnId: "t1",
    prompt: "hi",
    cwd: ".",
    sessionKey: "s1",
    profile: { ...baseProfile, contextWindow: 8192, maxOutputTokens: 2048 },
  }));
  assert.equal(explicitCfg.providers["aster-local"].models[0].contextWindow, 8192);
  assert.equal(explicitCfg.providers["aster-local"].models[0].maxTokens, 2048);

  const fallbackCfg = JSON.parse(buildModelsConfig({
    turnId: "t2",
    prompt: "hi",
    cwd: ".",
    sessionKey: "s2",
    profile: baseProfile,
  }));
  assert.equal(fallbackCfg.providers["aster-local"].models[0].contextWindow, 32768);
  assert.notEqual(fallbackCfg.providers["aster-local"].models[0].contextWindow, 128000);
});

test("Pi stream delta mapper drops toolcall_delta raw JSON args and only forwards text_delta/thinking_delta", () => {
  assert.deepEqual(mapPiAssistantDeltaEvent("text_delta", "你好"), { type: "text.delta", delta: "你好" });
  assert.deepEqual(mapPiAssistantDeltaEvent("thinking_delta", "思考中"), { type: "thought.delta", delta: "思考中" });
  assert.equal(mapPiAssistantDeltaEvent("toolcall_delta", '{"path":"D:/Test"}'), null);
  assert.equal(mapPiAssistantDeltaEvent("toolcall_start", '{"command":"ls"}'), null);
  assert.equal(mapPiAssistantDeltaEvent("toolcall_end", "}"), null);
});

test("Pi MCP file marks aster_browser as direct exposure and allowlist permits MCP browser tool", () => {
  const mcp = buildPiMcpFile([], { command: "node", args: ["browser.mjs"], env: { ASTER_MCP_CAP: "abc" } });
  assert.equal(mcp.mcpServers.aster_browser?.exposure, "direct");

  const withBrowserOnly = buildPiAllowedTools({ hasBash: true, hasExternalMcp: false, hasBrowserMcp: true });
  assert.ok(withBrowserOnly.includes("mcp__aster_browser__*"));
  assert.ok(!withBrowserOnly.includes("mcp__*"));

  const withExternal = buildPiAllowedTools({ hasBash: false, hasExternalMcp: true, hasBrowserMcp: true });
  assert.ok(withExternal.includes("mcp__*"));

  const withAsterOnly = buildPiAllowedTools({ hasBash: true, hasExternalMcp: false, hasBrowserMcp: false, hasAsterMcp: true });
  assert.ok(withAsterOnly.includes("mcp__aster__*"));
  assert.ok(!withAsterOnly.includes("mcp__*"));

  const mcpWithAster = buildPiMcpFile(
    [],
    undefined,
    process.env,
    { command: "node", args: ["mcp-server.mjs"], env: { ASTER_MCP_CAP: "xyz", ASTER_MCP_TOOLS: "memory_search,memory_propose" } },
  );
  assert.equal(mcpWithAster.mcpServers.aster?.exposure, "direct");
});

test("Pi retry cap is raised to 20, output defaults to >=16k with vision input support, and /learn allows workspace tools", async () => {
  assert.equal(DEFAULT_PI_MAX_RETRIES, 20);
  assert.equal(MAX_OUTPUT_CONTINUATIONS, 6);
  const settings = JSON.parse(buildPiSettingsJson());
  assert.equal(settings.retry.enabled, true);
  assert.equal(settings.retry.maxRetries, 20);
  assert.equal(settings.retry.provider.maxRetries, 20);

  assert.equal(isTruncatedStopReason("length"), true);
  assert.equal(isTruncatedStopReason("max_tokens"), true);
  assert.equal(isTruncatedStopReason("stop"), false);
  assert.equal(isRetryablePiError("HTTP 429 rate limit"), true);
  assert.equal(isRetryablePiError("upstream timeout"), true);
  assert.equal(isRetryablePiError("401 invalid api key"), false);

  const cfg = JSON.parse(buildModelsConfig({
    turnId: "t-vis",
    prompt: "inspect screenshot",
    cwd: ".",
    sessionKey: "s-vis",
    profile: {
      profileId: "p1",
      label: "Test",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com",
      apiKey: "secret",
      modelId: "gpt-4o",
      supportsVision: true,
    },
  }));
  const modelCfg = cfg.providers["aster-local"].models[0];
  assert.deepEqual(modelCfg.input, ["text", "image"]);
  assert.ok(modelCfg.maxTokens >= 16_384);

  const dir = mkdtempSync(join(tmpdir(), "aster-pi-learn-"));
  try {
    writeFileSync(join(dir, "NOTES.md"), "ok");
    const learnRead = evaluatePiToolPolicy({ mode: "learn", workspace: dir, toolName: "read", input: { path: "NOTES.md" } });
    assert.notEqual(learnRead.action, "deny");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Go DeepSeek reasoning levels are exposed and verified before prompt", async () => {
  const {resolvePiReasoning}=await import("../../../packages/protocol/src/pi-reasoning.ts");
  const {configurePiEffort}=await import("./pi-reasoning.ts");
  const profile={profileId:"p",label:"Go",baseUrl:"https://opencode.ai/inference/go/openai/v1",apiKey:"fake",modelId:"deepseek-v4.1-flash"};
  const input={turnId:"t",prompt:"test",cwd:".",sessionKey:"s",profile,effort:"max"};
  const capability=resolvePiReasoning(profile.baseUrl,profile.modelId);
  assert.deepEqual(capability?.options.map(x=>x.value),["low","high","max"]);
  assert.equal(resolvePiReasoning("https://unknown.example/v1",profile.modelId),undefined);
  const model=JSON.parse(buildModelsConfig(input)).providers["aster-local"].models[0];
  assert.equal(model.reasoning,true);
  assert.equal(model.thinkingLevelMap.max,"max");
  assert.equal(model.compat.thinkingFormat,"deepseek");
  const commands:string[]=[];
  let current="high";
  const request=async (command:string,body:Record<string,unknown>)=>{
    commands.push(command);
    if(command==="get_available_thinking_levels")return {success:true,data:{levels:["low","high","max"]}};
    if(command==="set_thinking_level"){current=String(body.level);return {success:true};}
    return {success:true,data:{thinkingLevel:current}};
  };
  assert.equal(await configurePiEffort(input,request),"max");
  assert.deepEqual(commands,["get_available_thinking_levels","set_thinking_level","get_state"]);
  assert.equal(await configurePiEffort({...input,effort:undefined},request),"high");
  await assert.rejects(()=>configurePiEffort({...input,effort:"medium"},request),/Unsupported/);
  await assert.rejects(()=>configurePiEffort(input,async(command)=>command==="get_available_thinking_levels"?{success:true,data:{levels:["low","high","max"]}}:command==="set_thinking_level"?{success:true}:{success:true,data:{thinkingLevel:"high"}}),/did not confirm/);
});

test("generated Pi guard is self-contained and preserves every first-party tool argument", async () => {
  const {GUARD_EXTENSION}=await import("./pi-policy.ts");
  const {PI_SUPPORTED_C_TOOLS,C_TOOL_NAMES,stableStringify}=await import("../../../packages/protocol/src/index.ts");
  const {cToolNameFrom}=await import("./acp-permissions.ts");
  const {default:guard}=await import("data:text/javascript;base64,"+Buffer.from(GUARD_EXTENSION).toString("base64"));
  let handler: (event:unknown,context:unknown)=>Promise<unknown>;
  guard({on:(name:string,fn:typeof handler)=>{assert.equal(name,"tool_call");handler=fn;}});
  for (const name of ["read","ls","bash","powershell",...PI_SUPPORTED_C_TOOLS,...PI_SUPPORTED_C_TOOLS.map(n=>"mcp__aster__"+n)]) {
    const nested={items:[{id:"a",text:"Task",status:"pending"}],rows:[["a",1],["b",2]],text:"x".repeat(5000)};
    const input=PI_SUPPORTED_C_TOOLS.includes(name as never)||name.startsWith("mcp__aster__")?nested:{path:".",command:"pwd"};
    let called=false;
    const result=await handler!({toolName:name,toolCallId:"test",input},{hasUI:true,ui:{confirm:async(_title:string,msg:string)=>{
      called=true;const parsed=JSON.parse(msg.slice("ASTER_TOOL_APPROVAL:".length));assert.equal(parsed.toolName,name);assert.equal(stableStringify(parsed.input),stableStringify(input));return true;
    }}});
    assert.equal(called,true,name);assert.equal(result,undefined,name);
    const denied=await handler!({toolName:name,input},{hasUI:true,ui:{confirm:async()=>false}});
    assert.equal((denied as {block:boolean}).block,true);
  }
  for(const tool of C_TOOL_NAMES) assert.equal(cToolNameFrom({serverName:"aster",toolNames:[...C_TOOL_NAMES]},{title:"mcp__aster__"+tool,kind:"execute"}),tool);
});

test("MCP tools/list exposes every registered tool with a schema", async () => {
  const {spawnSync}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const {C_TOOL_NAMES}=await import("../../../packages/protocol/src/index.ts");
  const script=fileURLToPath(new URL("./c-tools/mcp-server.mjs",import.meta.url));
  const result=spawnSync(process.execPath,[script],{input:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",params:{}})+"\n",encoding:"utf8",timeout:5000,env:{...process.env,ASTER_MCP_TOOLS:C_TOOL_NAMES.join(","),ASTER_MCP_GATEWAY_URL:"",ASTER_MCP_CAP:"",ASTER_MCP_EVENT_LOG:"",ASTER_MCP_LIST_MODE:"normal"}});
  assert.equal(result.status,0,result.stderr);
  const tools=JSON.parse(result.stdout.trim().split("\n")[0]!).result.tools;
  assert.deepEqual(tools.map((tool:{name:string})=>tool.name).sort(),[...C_TOOL_NAMES].sort());
  for(const tool of tools)assert.equal(tool.inputSchema.type,"object",tool.name);
});

test("Pi approval payload binds all supported tools to exact gateway names and digests",async()=>{
  const {PiRpcClient}=await import("./pi-rpc.ts");
  const {PI_SUPPORTED_C_TOOLS,probeSha256Hex,stableStringify}=await import("../../../packages/protocol/src/index.ts");
  const {cToolNameFrom}=await import("./acp-permissions.ts");
  const client=new PiRpcClient({turnId:"contract",prompt:"",sessionKey:"test",cwd:process.cwd(),profile:{profileId:"test",label:"test",baseUrl:"https://example.invalid",apiKey:"test-only",modelId:"test"}},{onEvent:()=>{},onPermission:()=>{}});
  const build=(client as unknown as {buildPiApprovalPayload:(name:string,args:Record<string,unknown>,cwd:string,policy:unknown)=>{tool:string;argsDigest?:string}}).buildPiApprovalPayload.bind(client);
  for(const tool of PI_SUPPORTED_C_TOOLS){
    const args={action:"list",items:[{id:"x",text:"review",status:"pending"}]};
    for(const name of [tool,"mcp__aster__"+tool]){
      const policy=evaluatePiToolPolicy({workspace:process.cwd(),toolName:name,input:args});
      assert.equal(policy.action,"ask",name);
      const result=build(name,args,process.cwd(),policy);
      assert.equal(result.tool,tool,name);
      assert.equal(result.argsDigest,probeSha256Hex(stableStringify(args)),name);
    }
    assert.equal(cToolNameFrom({serverName:"aster",toolNames:[tool]},{title:"mcp__foreign__"+tool,kind:"execute"}),undefined);
  }
});
