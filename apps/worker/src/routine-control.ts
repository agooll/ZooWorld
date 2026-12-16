import type { ServerEvent } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { routineFromRow } from "./routines-service.ts";
import { nextFlexibleRunAt } from "./routines.ts";

export interface RoutineControlHost {
  sql: SqlStorage;
  one(query:string,...bindings:unknown[]):Row|undefined;
  scheduleAlarm():Promise<void>;
  syncFolderWatchers?():void;
  publish(kind:ServerEvent["kind"],payload:Record<string,unknown>,persist?:boolean):void;
}

export async function setRoutineEnabled(host:RoutineControlHost,id:string,body:{enabled?:boolean;runAt?:number}):Promise<Response>{
  const row=host.one("SELECT * FROM routines WHERE id=?",id);
  if(!row)return jsonResponse({error:"定时任务不存在",code:"ROUTINE_NOT_FOUND"},404);
  if(typeof body.enabled!=="boolean")return jsonResponse({error:"enabled 必须为布尔值",code:"INVALID_ARGS"},400);
  const folder=row.trigger_type==="folder",once=row.schedule_mode==="once";
  let next=folder?0:asNumber(row.next_run_at);
  let runAt=asNumber(row.run_at)||null;
  if(body.enabled&&!folder){
    if(once){
      const candidate=typeof body.runAt==="number"&&Number.isFinite(body.runAt)?body.runAt:runAt;
      if(!candidate||candidate<=Date.now())return jsonResponse({error:"单次任务时间已过，请重新设定时间或立即运行",code:"ROUTINE_TIME_EXPIRED"},400);
      next=candidate;runAt=candidate;
    }else{
      try {next=nextFlexibleRunAt(asString(row.cron),asString(row.timezone,"Asia/Shanghai"),Date.now());}
      catch(err){return jsonResponse({error:err instanceof Error?err.message:String(err),code:"INVALID_CRON"},400);}
    }
  }
  host.sql.exec("UPDATE routines SET enabled=?, next_run_at=?, run_at=? WHERE id=?",body.enabled?1:0,next,runAt,id);
  await host.scheduleAlarm();host.syncFolderWatchers?.();
  const routine=routineFromRow(host.one("SELECT * FROM routines WHERE id=?",id)!);
  host.publish("routine.upsert",{routine});
  return jsonResponse({routine});
}

export async function deleteRoutineRecord(host:RoutineControlHost,id:string):Promise<Response>{
  const row=host.one("SELECT * FROM routines WHERE id=?",id);
  if(!row)return jsonResponse({error:"定时任务不存在",code:"ROUTINE_NOT_FOUND"},404);
  if(row.status==="running"||row.pending_turn_id)return jsonResponse({error:"定时任务正在运行，请先结束当前执行",code:"ROUTINE_BUSY"},409);
  host.sql.exec("DELETE FROM routine_runs WHERE routine_id=?",id);
  host.sql.exec("DELETE FROM routines WHERE id=?",id);
  await host.scheduleAlarm();host.syncFolderWatchers?.();
  host.publish("routine.deleted",{routineId:id});
  return jsonResponse({deleted:id});
}
