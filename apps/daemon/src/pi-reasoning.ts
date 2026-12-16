import { resolvePiReasoning } from "../../../packages/protocol/src/pi-reasoning.ts";
import type { PiTurnInput } from "./pi-rpc-config.ts";

type Request = (command:string, body:Record<string,unknown>, timeout:number)=>Promise<{success:boolean;data?:unknown;error?:string}>;
export async function configurePiEffort(input:PiTurnInput, request:Request):Promise<string|undefined> {
  const {baseUrl,modelId,protocol}=input.profile;
  const config=resolvePiReasoning(baseUrl,modelId,protocol);
  const selected=input.effort || config?.effortDefault;
  if(!selected)return undefined;
  if(!config?.options.some(option=>option.value===selected))throw new Error("Unsupported reasoning effort: "+selected);
  const available=await request("get_available_thinking_levels",{},10000);
  const levels=(available.data as {levels?:unknown})?.levels;
  if(!available.success||!Array.isArray(levels)||!levels.includes(selected))throw new Error("Pi runtime does not support reasoning effort: "+selected);
  const updated=await request("set_thinking_level",{level:selected},10000);
  if(!updated.success)throw new Error("Pi rejected reasoning effort: "+selected);
  const state=await request("get_state",{},10000);
  if(!state.success||(state.data as {thinkingLevel?:string})?.thinkingLevel!==selected)throw new Error("Pi did not confirm reasoning effort: "+selected);
  return selected;
}
