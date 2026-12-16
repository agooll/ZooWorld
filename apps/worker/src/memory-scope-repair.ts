import { syncMemorySearchIndex } from "./memory-index.ts";
import type {SchemaMigrationDeps} from "./schema.ts";
import {asString,type Row} from "./do-utils.ts";
import {memoryScopeIdentity} from "./memory-scope.ts";

type Host=Pick<SchemaMigrationDeps,"sql"|"query"|"one"|"metaGet"|"metaSet">;

/** One-time conservative repair of older shared memory rows; never deletes content. */
export function repairLegacyMemoryScopes(host:Host,now=Date.now()):{moved:number;quarantined:number;accepted:number;invalidDreams:number;deduped:number}{
  const marker="memory_scope_isolation_v2";
  if(host.metaGet(marker))return {moved:0,quarantined:0,accepted:0,invalidDreams:0,deduped:0};
  const stats={moved:0,quarantined:0,accepted:0,invalidDreams:0,deduped:0};
  const origin=(id:unknown):{roomId?:string;direct:boolean}|undefined=>{
    let tid=asString(id),direct=true;
    const seen=new Set<string>();
    while(tid&&!seen.has(tid)){
      seen.add(tid);
      const r=host.one<Row>("SELECT id,kind,room_id,parent_thread_id FROM threads WHERE id=?",tid);
      if(!r)return undefined;
      if(r.room_id)return {roomId:asString(r.room_id),direct:false};
      if(r.kind==="room")return {direct:false};
      direct=direct&&r.kind==="direct"&&!r.parent_thread_id;
      tid=asString(r.parent_thread_id);
      if(!tid)return {direct};
    }
    return undefined;
  };
  const users=host.query<Row>("SELECT * FROM memories WHERE scope IN ('user','global') AND status IN ('accepted','proposed') AND archived_at IS NULL");
  for(const row of users){
    const id=asString(row.id),source=asString(row.source);
    const job=source==="extraction"?host.one<Row>("SELECT thread_id,room_id FROM memory_extraction_jobs WHERE source_event_id||':'||candidate_key=? LIMIT 1",asString(row.source_ref)):undefined;
    const threadId=asString(job?.thread_id??row.thread_id ?? (source==="llm_capture"?row.source_ref:null));
    const initial=origin(threadId);
    let roomId=asString(row.room_id??job?.room_id??initial?.roomId);
    let unknown=false;
    if(!roomId&&(source==="llm_capture"||source==="dream_learned")){
      const quote=asString(row.evidence_quote).trim();
      if(quote.length>=4){
        const hits=host.query<Row>("SELECT DISTINCT thread_id FROM messages WHERE role='user' AND instr(text,?)>0 LIMIT 100",quote);
        const matches=hits.map(h=>origin(h.thread_id)).filter(Boolean);
        const rooms=[...new Set(matches.map(x=>x?.roomId).filter(Boolean))];
        const direct=matches.some(x=>x?.direct);
        if(!direct&&rooms.length===1)roomId=rooms[0]!;
        else if(!direct&&rooms.length>1)unknown=true;
      }
    }
    if(roomId&&host.one("SELECT id FROM rooms WHERE id=?",roomId)){
      const conflict=host.one<Row>("SELECT id,value FROM memories WHERE scope='room' AND room_id=? AND key=? AND status='accepted' AND archived_at IS NULL LIMIT 1",roomId,asString(row.key));
      const status=conflict&&conflict.value!==row.value?"proposed":asString(row.status);
      host.sql.exec("UPDATE memories SET scope='room',room_id=?,thread_id=?,status=?,supersedes_id=?,updated_at=? WHERE id=?",roomId,initial?.roomId===roomId?threadId:null,status,conflict&&status==="proposed"?conflict.id:null,now,id);
      host.sql.exec("UPDATE rooms SET memory_version=memory_version+1 WHERE id=?",roomId);
      syncMemorySearchIndex(host.sql,{id,key:asString(row.key),value:asString(row.value),tags:asString(row.tags,"[]"),status},now);
      stats.moved++;
    }else if(roomId||unknown||initial&&!initial.direct){
      let tags:string[]=[];try{const parsed=JSON.parse(asString(row.tags,"[]"));if(Array.isArray(parsed))tags=parsed.filter(x=>typeof x==="string");}catch{}
      host.sql.exec("UPDATE memories SET archived_at=?,updated_at=?,tags=? WHERE id=?",now,now,JSON.stringify([...new Set([...tags,"scope_quarantine"])]),id);
      host.sql.exec("DELETE FROM memory_terms WHERE memory_id=?",id);
      stats.quarantined++;
    }
  }
  // Old high-confidence deterministic proposals may safely become active if they are new in their true owner scope.
  for(const row of host.query<Row>("SELECT * FROM memories WHERE source='extraction' AND status='proposed' AND supersedes_id IS NULL AND confidence>=0.85 AND archived_at IS NULL")){
    const job=host.one<Row>("SELECT thread_id,room_id FROM memory_extraction_jobs WHERE source_event_id||':'||candidate_key=? LIMIT 1",asString(row.source_ref));
    if(!job)continue;
    const o=origin(job.thread_id);
    if(!o || (o.roomId&&row.room_id!==o.roomId) || (!o.roomId&&!o.direct&&row.scope!=="thread"))continue;
    const owner=memoryScopeIdentity(row);
    if(!owner)continue;
    const conflict=host.query<Row>("SELECT * FROM memories WHERE key=? AND status='accepted' AND archived_at IS NULL",asString(row.key)).some(r=>memoryScopeIdentity(r)===owner);
    if(conflict)continue;
    host.sql.exec("UPDATE memories SET status='accepted',updated_at=? WHERE id=?",now,asString(row.id));
    syncMemorySearchIndex(host.sql,{id:asString(row.id),key:asString(row.key),value:asString(row.value),tags:asString(row.tags,"[]"),status:"accepted"},now);
    stats.accepted++;
  }
  const seen=new Set<string>();
  for(const row of host.query<Row>("SELECT * FROM memories WHERE status IN ('accepted','proposed') AND archived_at IS NULL ORDER BY CASE status WHEN 'accepted' THEN 0 ELSE 1 END,updated_at DESC")){
    const owner=memoryScopeIdentity(row);if(!owner)continue;
    const key=JSON.stringify([owner,row.key,row.value]);
    if(seen.has(key)&&row.status==="proposed"){host.sql.exec("UPDATE memories SET status='superseded',updated_at=? WHERE id=?",now,asString(row.id));host.sql.exec("DELETE FROM memory_terms WHERE memory_id=?",asString(row.id));stats.deduped++;}
    seen.add(key);
  }
  // Reject previously generated cross-owner consolidation proposals before they can be applied.
  for(const proposal of host.query<Row>("SELECT id,source_ids_json FROM memory_dream_proposals WHERE status='pending'")){
    let ids:unknown;try{ids=JSON.parse(asString(proposal.source_ids_json,"[]"));}catch{continue;}
    if(!Array.isArray(ids)||ids.length<2)continue;
    const keys=ids.map(id=>{const row=host.one<Row>("SELECT * FROM memories WHERE id=?",id);return row?memoryScopeIdentity(row):undefined;});
    if(keys.some(k=>!k||k!==keys[0])){
      host.sql.exec("UPDATE memory_dream_proposals SET status='rejected',resolved_at=? WHERE id=?",now,asString(proposal.id));
      stats.invalidDreams++;
    }
  }
  if(stats.moved||stats.quarantined||stats.accepted){
    // Rotate conversational context after reindexing repaired rows.
    host.sql.exec("UPDATE bots SET memory_version=memory_version+1");
    host.sql.exec("UPDATE threads SET memory_version=memory_version+1");
    host.sql.exec("UPDATE rooms SET memory_version=memory_version+1");

  }
  host.metaSet(marker,stats);
  return stats;
}
