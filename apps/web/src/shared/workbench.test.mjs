import test from "node:test";
import assert from "node:assert/strict";
import {summarize,repeated,recall,chooseModel,cards,research} from "./workbench.ts";

test("deduplicates rows and retains zeros",()=>{
  const s=summarize([["a","b"],[" x ","0"],["x","0"],["y","2"],["",""]]);
  assert.equal(s.rows.length,2);assert.equal(s.columns[1].avg,1);
});
test("repetition and recall keep user instructions distinct from assistant responses",()=>{
  const h=["生成生产报表2026","生成生产报表2025","必须保留原始数据"].map((text,i)=>({role:"user",id:String(i),text}));
  assert.equal(repeated(h)[0].count,2);
  assert.deepEqual(repeated(h.map(x=>({...x,successful:0}))),[]);
  assert.match(recall(h,"原始数据"),/^\[2\]/);
});
test("model routing excludes unavailable providers and incompatible inputs",()=>{
  const models=[{id:"x",label:"mini",free:true},{id:"y",label:"pro",supportsAttachments:true},{id:"z",label:"pro",executable:false}];
  assert.equal(chooseModel(models,"hi",false,{}).id,"x");
  assert.equal(chooseModel(models,"分析",true,{}).id,"y");
  assert.equal(chooseModel(models,"分析",false,{}).id,"y");
});
test("malformed entries do not hide good file cards",()=>{
  const file={id:"abcdef12-1234-1234-1234-abcdef123456",name:"中文.pdf"};
  assert.equal(cards([{attachments_json:"{"},{attachments_json:JSON.stringify([file])}])[0].name,file.name);
});
test("research merges multiple sources, expands a second query and deduplicates",async t=>{
  const urls=[];
  t.mock.method(globalThis,"fetch",async url=>{
    urls.push(url);
    return Response.json(url.includes("wikipedia")?{query:{pages:{a:{title:"光学",pageid:1,extract:"光学知识"}}}}:{results:[{title:"Optics",id:"https://openalex.org/a",publication_year:2024}]});
  });
  const report=await research("光");
  assert.equal(urls.length,3);
  assert.equal(report.match(/Optics/g).length,1);
  assert.match(report,/光学知识/);
});
