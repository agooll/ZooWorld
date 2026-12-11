import test from "node:test";
import assert from "node:assert/strict";
import { ASTER_PLAN_SYSTEM_PROMPT, ASTER_SYSTEM_PROMPT } from "./identity.ts";

test("daemon system identity keeps Zoo World platform boundary while allowing per-turn member identity", () => {
  assert.match(ASTER_SYSTEM_PROMPT, /你是 Zoo World/);
  assert.match(ASTER_SYSTEM_PROMPT, /不要模仿或沿用/);
  assert.match(ASTER_SYSTEM_PROMPT, /审批/);
  assert.match(ASTER_SYSTEM_PROMPT, /\[身份与边界\]/);
  assert.match(ASTER_SYSTEM_PROMPT, /严禁通过搜索工作区、本地目录/);
  assert.doesNotMatch(ASTER_SYSTEM_PROMPT, /你的名字始终是 Zoo World/);
  assert.doesNotMatch(ASTER_SYSTEM_PROMPT, /对外身份始终是 Zoo World/);
  assert.doesNotMatch(ASTER_SYSTEM_PROMPT, /OpenCode/);
  assert.doesNotMatch(ASTER_SYSTEM_PROMPT, /Crouton|Alpha/i);
  assert.doesNotMatch(ASTER_SYSTEM_PROMPT, /running in/i);

  assert.match(ASTER_PLAN_SYSTEM_PROMPT, /仅规划/);
  assert.match(ASTER_PLAN_SYSTEM_PROMPT, /严禁尝试、请求、模拟或输出任何工具调用/);
  assert.doesNotMatch(ASTER_PLAN_SYSTEM_PROMPT, /必要时才使用 shell/);
});
