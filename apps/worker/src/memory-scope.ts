import type {ThreadInfo,MemoryInfo} from "../../../packages/protocol/src/index.ts";
import {asString,type Row} from "./do-utils.ts";

/** Resolve ownership using persisted thread ancestry, never model-supplied scope. */
export function memoryOrigin(thread:(id:string)=>ThreadInfo|undefined,id:string):{thread:ThreadInfo;roomId?:string;direct:boolean}|undefined{
  const initial=thread(id);
  if(!initial)return undefined;
  let current:ThreadInfo|undefined=initial;
  const seen=new Set<string>();
  while(current){
    if(seen.has(current.id))return undefined;
    seen.add(current.id);
    if(current.roomId)return {thread:initial,roomId:current.roomId,direct:false};
    if(current.kind==="room")return undefined;
    if(!current.parentThreadId)break;
    current=thread(current.parentThreadId);
    if(!current)return undefined;
  }
  return {thread:initial,direct:initial.kind==="direct"&&!initial.parentThreadId};
}

export function memoryScopeIdentity(row:Row):string|undefined{
  const scope=asString(row.scope),bot=asString(row.bot_id),tid=asString(row.thread_id),rid=asString(row.room_id);
  if(scope==="room")return rid?JSON.stringify([scope,rid]):undefined;
  if(scope==="thread")return bot&&tid?JSON.stringify([scope,bot,tid]):undefined;
  if(rid)return undefined;
  if(scope==="global")return bot?JSON.stringify([scope,bot]):undefined;
  return scope==="user"?scope:undefined;
}

export function sameMemoryOwner(a:MemoryInfo,b:MemoryInfo):boolean{
  const x=memoryScopeIdentity({scope:a.scope,bot_id:a.botId,thread_id:a.threadId,room_id:a.roomId});
  return Boolean(x&&x===memoryScopeIdentity({scope:b.scope,bot_id:b.botId,thread_id:b.threadId,room_id:b.roomId}));
}

/** Ignore malformed shared rows even prior to migration. Room-bound content belongs only to its room. */
export const SAFE_SHARED_MEMORY_SQL="room_id IS NULL AND (thread_id IS NULL OR NOT EXISTS (SELECT 1 FROM threads mt WHERE mt.id=memories.thread_id AND (mt.room_id IS NOT NULL OR mt.kind='room')))";
export const SAFE_SHARED_MEMORY_ALIAS_SQL="m.room_id IS NULL AND (m.thread_id IS NULL OR NOT EXISTS (SELECT 1 FROM threads mt WHERE mt.id=m.thread_id AND (mt.room_id IS NOT NULL OR mt.kind='room')))";

/** Personal sharing needs an explicit account-wide or first-person statement, never a generic project note. */
export function isExplicitUserSharedStatement(text:string):boolean{
  if(/(?:假设|假如|比如说|举个例子|what if|suppose|\bpretend\b)/i.test(text))return false;
  return /(?:我(?:叫|是|在|习惯|喜欢|偏好|通常|平时|一般|常用)|我的(?:名字|职业|身份|习惯|偏好)|叫我|称呼我|(?:所有|全体|每个)(?:机器人|伙伴|bot)|全局共享|跨机器人共享|my name is|call me|i (?:prefer|like|usually|work|am))/i.test(text);
}
