import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm,mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Vault,containerArgs,installWorkbench} from "./workbench.mjs";
import {createLocalEmbeddingClient} from "./semantic-vault.mjs";

test("Obsidian notes refresh without retaining deleted or hidden content", async t=>{
  const root=await mkdtemp(join(tmpdir(),"zoo-test-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const vault=new Vault(root);
  await mkdir(join(root,".obsidian"));
  await writeFile(join(root,".obsidian","private.md"),"敏感配置");
  await writeFile(join(root,"日报.md"),"深圳生产线 测试开发");
  assert.equal((await vault.refresh()).changed,1);
  assert.equal((await vault.refresh()).changed,0);
  assert.equal(vault.search("敏感配置").length,0);
  assert.equal(vault.search("生产线")[0].name,"日报.md");
  await writeFile(join(root,"日报.md"),"已更新");
  assert.equal((await vault.refresh()).changed,1);
  assert.equal(vault.search("生产线").length,0);
  await rm(join(root,"日报.md"));
  assert.equal((await vault.refresh()).count,0);
});
test("sandbox has no host mounts, credentials, network or elevated privileges",()=>{
  for(const lang of ["python","javascript"]){
    const args=containerArgs(lang,"--privileged","zoo-test");
    assert.equal(args.at(-1),"--privileged");
    for(const option of ["--network=none","--cap-drop=ALL","--read-only","--user=65534:65534"])assert.ok(args.includes(option));
    assert.ok(!args.includes("-v"));
  }
  assert.throws(()=>containerArgs("shell","x","test"));
});
test("desktop rejects remote IPC before accessing files",async()=>{
  let handler;
  installWorkbench({ipcMain:{handle:(_,fn)=>handler=fn},trustedSender:()=>{},getMode:()=>"remote"});
  await assert.rejects(handler({},"note",{text:"note"}),/本地模式/);
});

test("Vault hybrid semantic search recalls paraphrases, persists embedding cache, and degrades cleanly offline", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zoo-vault-hybrid-"));
  const cachePath = join(root, "..", `zoo-cache-${Date.now()}.json`);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(cachePath, { force: true });
  });

  await writeFile(join(root, "财务制度.md"), "出差费用结算规范：机票和酒店发票必须在月底前提交审批。");
  await writeFile(join(root, "周末计划.md"), "周六去海边骑行和露营。");

  const vectorize = (text) => {
    const s = String(text);
    if (/报销|差旅|费用|结算|发票|财务/.test(s)) return [1, 0, 0];
    if (/骑行|露营|海边|周末/.test(s)) return [0, 1, 0];
    return [0, 0, 1];
  };

  let embedCalls = 0;
  const mockEmbedder = {
    async embed(texts) {
      embedCalls += 1;
      return { model: "mock-bge-m3", vectors: texts.map(vectorize) };
    },
  };

  const vault = new Vault(root, { embedder: mockEmbedder, cachePath });
  await vault.refresh();

  // 纯词法检索对“报销怎么申请”零命中
  assert.equal(vault.search("报销怎么申请").length, 0);

  // 混合语义检索成功召回《财务制度.md》
  const hits = await vault.searchHybrid("报销怎么申请");
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].name, "财务制度.md");
  assert.equal(hits[0].mode, "hybrid");
  assert.ok(hits[0].denseCosine >= 0.99);
  assert.equal(embedCalls, 2); // 1 次 query + 1 次批量 chunk

  // 重建 Vault 实例后从磁盘缓存加载 chunk 向量，不再重复计算 chunk embedding
  embedCalls = 0;
  const reloaded = new Vault(root, { embedder: mockEmbedder, cachePath });
  await reloaded.refresh();
  const cachedHits = await reloaded.searchHybrid("差旅报销流程");
  assert.equal(cachedHits[0].name, "财务制度.md");
  assert.equal(cachedHits[0].mode, "hybrid");
  assert.equal(embedCalls, 1); // 仅 query embedding，0 次 chunk 重算

  // 无本地 Embedding 服务时零报错降级回词法/BM25
  const offlineVault = new Vault(root, {
    embedder: { async embed() { return null; } },
    cachePath: null,
  });
  await offlineVault.refresh();
  const fallbackHits = await offlineVault.searchHybrid("出差费用结算");
  assert.equal(fallbackHits[0].name, "财务制度.md");
  assert.equal(fallbackHits[0].mode, "lexical");
});

test("createLocalEmbeddingClient auto-discovers Ollama and cools down cleanly when offline", async () => {
  let probeCount = 0;
  const ollamaClient = createLocalEmbeddingClient({
    env: {},
    fetchImpl: async (url, init) => {
      probeCount += 1;
      if (String(url).includes("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3:8b" }, { name: "nomic-embed-text:latest" }] }), { status: 200 });
      }
      if (String(url).includes("/api/embed")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        assert.equal(body.model, "nomic-embed-text:latest");
        return new Response(JSON.stringify({ embeddings: body.input.map(() => [3, 4]) }), { status: 200 });
      }
      return new Response("", { status: 404 });
    },
  });
  const res = await ollamaClient.embed(["hello"]);
  assert.equal(res?.model, "nomic-embed-text:latest");
  assert.ok(Math.abs((res?.vectors[0][0] ?? 0) - 0.6) < 1e-6);

  // 离线冷却：连续调用不反复阻塞探测
  let failProbes = 0;
  const offlineClient = createLocalEmbeddingClient({
    env: {},
    cooldownMs: 60_000,
    fetchImpl: async () => {
      failProbes += 1;
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(await offlineClient.embed(["a"]), null);
  const probesAfterFirst = failProbes;
  assert.equal(await offlineClient.embed(["b"]), null);
  assert.equal(failProbes, probesAfterFirst);
});
