import test from "node:test";
import assert from "node:assert/strict";
import {buildTeamSteps,validateAndBuildSteps} from "../../web/src/components/goalStepEditor.ts";
import {ROOM_TEMPLATES} from "../../../packages/protocol/src/index.ts";
import {parseSteps,readySteps,verifyStepResult} from "../src/goals.ts";
import {nearestWriteDependencies,hasWriteDescendant} from "../src/goal-queries.ts";
test("six roles fan out then join before review and a single writeback",()=>{
  const members=ROOM_TEMPLATES.find(x=>x.id==="parallel-six").roles.map(r=>({...r,id:r.key}));
  const result=validateAndBuildSteps(buildTeamSteps(members,"web/app.ts","api/app.ts"));
  assert.ok(result.canSubmit,JSON.stringify(result.errors));
  const steps=parseSteps(result.payload).map((s,i)=>({...s,seq:i+1,id:String(i+1),status:i<2?"completed":"pending"}));
  const goal={steps};
  assert.deepEqual(readySteps(steps).map(s=>s.ownerBotId),["fox","wolf"]);
  steps[2].status="completed";
  assert.deepEqual(readySteps(steps).map(x=>x.seq),[4]);
  steps[3].status="completed";
  assert.deepEqual(readySteps(steps).map(x=>x.seq),[5]);
  for(const i of [4,5,6])assert.deepEqual(nearestWriteDependencies(goal,steps[i]).map(x=>x.seq),[3,4]);
  assert.equal(hasWriteDescendant(goal,steps[2]),true);
  assert.equal(hasWriteDescendant(goal,steps[6]),false);
  assert.equal(verifyStepResult(steps[5],{text:"验收通过",tools:[]}).ok,false);
  assert.equal(verifyStepResult(steps[5],{text:"验收失败",tools:[{status:"completed"}]}).ok,false);
  assert.equal(verifyStepResult(steps[5],{text:"验收通过\n已核对",tools:[{status:"completed"}]}).ok,true);
  const next={...steps[6],id:"8",seq:8,dependsOn:[7]};
  assert.deepEqual(nearestWriteDependencies(goal,next).map(x=>x.seq),[7]);
});
import {sameReviewedFiles} from "../src/goal-verification.ts";
import {reviseSkills,findSkill} from "../src/thread-skills.ts";
test("review rejects file substitution, omission and additions",()=>{
  const a={path:"a",action:"add",sha256:"abc"},b={path:"b",action:"delete",baseSha256:"def"};
  assert.ok(sameReviewedFiles([a,b],[b,a]));
  for(const files of [[a],[b,{...a,sha256:"other"}],[a,a],[a,b,{...a,path:"c"}]]) assert.ok(!sameReviewedFiles([a,b],files));
});
test("learned procedures require a matching prefix and support version replacement and removal",()=>{
  const v1=reviseSkills([],{trigger:"清洗表格",instructions:"去重"});
  const v2=reviseSkills(v1,{trigger:"清洗表格",instructions:"去重并排序"});
  assert.equal(findSkill(v2,"不要清洗表格"),undefined);
  assert.equal(findSkill(v2,"清洗表格 12月").version,2);
  assert.deepEqual(reviseSkills(v2,{trigger:"清洗表格",remove:true}),[]);
});

import {mkdtemp,rm,readFile,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {prepareWorkspace,snapshotWorkspace,mergeWorkspaces,writebackWorkspace} from "../../daemon/src/workspaces.ts";
test("parallel files stay isolated through QA and review and only the frozen merge is delivered",async t=>{
  const root=await mkdtemp(join(tmpdir(),"zoo-six-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const goalId="test-six";
  const prepare=async stepId=>{
    const args={stepId,goalId,attempt:1};
    return {...args,...await prepareWorkspace(root,args)};
  };
  const fox=await prepare("fox"),wolf=await prepare("wolf");
  const changesets=await Promise.all([fox,wolf].map(async args=>{
    await writeFile(join(root,args.workspace,args.stepId+".txt"),args.stepId);
    return (await snapshotWorkspace(root,args)).changeset;
  }));
  await assert.rejects(readFile(join(root,fox.workspace,"wolf.txt")));
  for(const role of ["panda","eagle","lion"]){
    const args=await prepare(role);
    const merge=await mergeWorkspaces(root,{...args,changesets});
    assert.deepEqual(merge.conflicts,[]);
    for(const id of ["fox","wolf"]){
      assert.equal(await readFile(join(root,args.workspace,id+".txt"),"utf8"),id);
      await assert.rejects(readFile(join(root,id+".txt")));
    }
    if(role==="lion"){
      const entries=(await snapshotWorkspace(root,args)).changeset;
      assert.ok(sameReviewedFiles(changesets.flat(),entries));
      assert.deepEqual((await writebackWorkspace(root,{goalId,entries})).conflicts,[]);
    }
  }
  assert.equal(await readFile(join(root,"fox.txt"),"utf8"),"fox");
  assert.equal(await readFile(join(root,"wolf.txt"),"utf8"),"wolf");
});
