import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluatePrivacyRoute,
  isValidChineseIdCard,
  isValidLuhnCard,
  redactSensitiveText,
  restoreRedactedText,
} from "../../../packages/protocol/src/index.ts";

test("redactSensitiveText detects secrets & PII with checksum validation and never leaks plaintext in audit", () => {
  // 真实校验通过的 18 位测试身份证号（11010519491231002X）与 Luhn 通过测试卡号
  const validId = "11010519491231002X";
  const invalidId = "110105194912310029";
  const validCard = "4111111111111111";
  const invalidCard = "4111111111111112";
  const apiKey = "sk-proj-abc1234567890XYZ9876543210";
  const mobile = "13812345678";

  assert.equal(isValidChineseIdCard(validId), true);
  assert.equal(isValidChineseIdCard(invalidId), false);
  assert.equal(isValidLuhnCard(validCard), true);
  assert.equal(isValidLuhnCard(invalidCard), false);

  const input = [
    `联系手机：${mobile}`,
    `身份证：${validId}（无效号：${invalidId}）`,
    `银行卡：${validCard}（无效卡：${invalidCard}）`,
    `API_KEY=${apiKey}`,
    `password="MySuperSecret!2026"`,
  ].join("\n");

  const res = redactSensitiveText(input);
  assert.equal(res.changed, true);
  assert.equal(res.findings.length, 5);
  assert.ok(!res.redactedText.includes(mobile));
  assert.ok(!res.redactedText.includes(validId));
  assert.ok(!res.redactedText.includes(validCard));
  assert.ok(!res.redactedText.includes(apiKey));
  assert.ok(!res.redactedText.includes("MySuperSecret!2026"));
  // 无效校验号不被误伤
  assert.ok(res.redactedText.includes(invalidId));
  assert.ok(res.redactedText.includes(invalidCard));

  // 审计摘要绝不包含明文敏感值
  const auditJson = JSON.stringify(res.auditSummary);
  assert.ok(!auditJson.includes(apiKey));
  assert.ok(!auditJson.includes(validId));
  assert.ok(!auditJson.includes(mobile));
  assert.ok(!auditJson.includes("MySuperSecret!2026"));

  // 占位符可完整还原
  assert.equal(restoreRedactedText(res.redactedText, res.tokenMap), input);

  // 白名单跳过指定值
  const allowed = redactSensitiveText(`电话 ${mobile}`, { allowlist: [mobile] });
  assert.equal(allowed.changed, false);
  assert.equal(allowed.redactedText, `电话 ${mobile}`);
});

test("evaluatePrivacyRoute enforces redact, force_local, block, and local-model bypass policies", () => {
  const secretPrompt = "请帮我检查这段配置：Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.testpayload123";

  const redacted = evaluatePrivacyRoute(secretPrompt, {
    mode: "redact",
    targetModel: "openai/gpt-5",
    targetIsLocalModel: false,
  });
  assert.equal(redacted.action, "redact");
  assert.ok(redacted.effectiveText.includes("[DLP_API_KEY_1]"));

  const routedLocal = evaluatePrivacyRoute(secretPrompt, {
    mode: "force_local",
    targetModel: "openai/gpt-5",
    targetIsLocalModel: false,
    localFallbackModel: "ollama/qwen3:8b",
  });
  assert.equal(routedLocal.action, "route_local");
  assert.equal(routedLocal.targetModel, "ollama/qwen3:8b");
  assert.equal(routedLocal.effectiveText, secretPrompt);

  const blockedNoLocal = evaluatePrivacyRoute(secretPrompt, {
    mode: "force_local",
    targetModel: "openai/gpt-5",
    targetIsLocalModel: false,
  });
  assert.equal(blockedNoLocal.action, "block");
  assert.equal(blockedNoLocal.effectiveText, "");

  const localPass = evaluatePrivacyRoute(secretPrompt, {
    mode: "block",
    targetModel: "ollama/qwen3:8b",
    targetIsLocalModel: true,
  });
  assert.equal(localPass.action, "allow");
  assert.equal(localPass.effectiveText, secretPrompt);
});
