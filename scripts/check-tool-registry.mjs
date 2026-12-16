import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {C_TOOL_NAMES} from "../packages/protocol/src/thread.ts";

export function checkToolRegistry(server){
  const expected=[...C_TOOL_NAMES].sort();
  const r=spawnSync(process.execPath,[resolve(server)],{
    input:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",params:{}})+"\n",
    encoding:"utf8",timeout:5000,env:{...process.env,ASTER_MCP_TOOLS:expected.join(","),ASTER_MCP_GATEWAY_URL:"",ASTER_MCP_CAP:"",ASTER_MCP_EVENT_LOG:"",ASTER_MCP_LIST_MODE:"normal",ASTER_MCP_LIST_DELAY_MS:"0"}
  });
  if(r.status!==0)throw Error("MCP registry subprocess failed: "+String(r.stderr).slice(-400));
  const definitions=JSON.parse(r.stdout.trim().split("\n")[0]).result.tools;
  const actual=definitions.map(tool=>tool.name).sort();
  if(JSON.stringify(actual)!==JSON.stringify(expected)||definitions.some(tool=>tool.inputSchema?.type!=="object"))throw Error("Packaged MCP registry differs from protocol: "+JSON.stringify({expected,actual}));
  console.log("Packaged MCP tool registry verified: "+actual.length+" tools");
}
