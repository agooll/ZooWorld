import {deleteGoalBudgetLedgerForThreads} from "./goal-budget.ts";

/** Remove thread-scoped state before deleting the owning threads/turns. */
export function deleteThreadOwnedRecords(sql:SqlStorage,threadIds:string[]):void{
  if(!threadIds.length)return;
  const slots=threadIds.map(()=>"?").join(",");
  for(const table of ["check_backs","condition_waits","thread_todos","user_questions","tool_calls"]){
    sql.exec(`DELETE FROM ${table} WHERE thread_id IN (${slots})`,...threadIds);
  }
  deleteGoalBudgetLedgerForThreads(sql,threadIds);
  for(const table of ["goal_attempt_risks","goal_verifications","goal_events","goal_steps"]){
    sql.exec(`DELETE FROM ${table} WHERE goal_id IN (SELECT id FROM goals WHERE thread_id IN (${slots}))`,...threadIds);
  }
  sql.exec(`DELETE FROM goals WHERE thread_id IN (${slots})`,...threadIds);
  sql.exec(`DELETE FROM memory_terms WHERE memory_id IN (SELECT id FROM memories WHERE scope='thread' AND thread_id IN (${slots}))`,...threadIds);
  sql.exec(`DELETE FROM memories WHERE scope='thread' AND thread_id IN (${slots})`,...threadIds);
  sql.exec(`UPDATE routines SET thread_id=NULL WHERE thread_id IN (${slots})`,...threadIds);
}
