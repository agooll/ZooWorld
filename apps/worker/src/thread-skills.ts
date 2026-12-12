export type LearnedSkill={trigger:string;instructions:string;version:number;updated:number};
export function readSkills(raw:unknown):LearnedSkill[]{
  return Array.isArray(raw)?raw.filter(x=>x&&typeof x.trigger==="string"&&typeof x.instructions==="string"&&Number.isInteger(x.version)).slice(0,40):[];
}
export function findSkill(raw:unknown,query:string){
  const text=query.trim().toLowerCase();
  return readSkills(raw).filter(x=>text.startsWith(x.trigger.toLowerCase())).sort((a,b)=>b.trigger.length-a.trigger.length||b.version-a.version)[0];
}
export function reviseSkills(raw:unknown,input:{trigger?:unknown;instructions?:unknown;remove?:boolean}){
  const list=readSkills(raw);
  if(typeof input?.trigger!=="string"||input.trigger.trim().length<2||input.trigger.length>80||/[\n\r]/.test(input.trigger))throw Error("触发词需要 2 至 80 个字符");
  const trigger=input.trigger.trim().toLowerCase();
  if(input.remove===true)return list.filter(x=>x.trigger!==trigger);
  if(typeof input.instructions!=="string"||!input.instructions.trim()||input.instructions.length>6000)throw Error("技能内容需要 1 至 6000 字");
  if(list.length>=40)throw Error("已保存 40 个版本，请先移除不用的技能");
  const version=Math.max(0,...list.filter(x=>x.trigger===trigger).map(x=>x.version))+1;
  return [{trigger,instructions:input.instructions.trim(),version,updated:Date.now()},...list];
}