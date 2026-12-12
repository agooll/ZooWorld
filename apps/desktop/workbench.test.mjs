import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm,mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Vault,containerArgs,installWorkbench} from "./workbench.mjs";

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
