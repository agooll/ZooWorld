import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildMeetingMinutesPrompt,
  detectLocalWhisperEngine,
  selectImageProcessingStrategy,
  transcribeLocalAudio,
} from "./multimodal-media.ts";

test("transcribeLocalAudio integrates local HTTP Whisper, CLI Whisper, and clear offline guidance", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zoo-whisper-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const audioFile = join(dir, "meeting.webm");
  await writeFile(audioFile, Buffer.from("fake-audio-bytes"));

  // 1) Local Whisper HTTP endpoint
  const httpRes = await transcribeLocalAudio(audioFile, {
    endpointUrl: "http://127.0.0.1:8080/v1/audio/transcriptions",
    language: "zh",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          text: "下周三发布 v0.2 版本，张三负责验收。",
          language: "zh",
          segments: [{ start: 12, end: 18, speaker: "主持人", text: "下周三发布 v0.2 版本，张三负责验收。" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  assert.equal(httpRes.ok, true);
  assert.equal(httpRes.language, "zh");
  const prompt = buildMeetingMinutesPrompt(httpRes);
  assert.match(prompt, /\[12s\] 主持人:/);
  assert.match(prompt, /行动项清单/);

  // 2) Local CLI Whisper
  const cliRes = await transcribeLocalAudio(audioFile, {
    env: {},
    execImpl: (cmd) => {
      if (cmd === "where.exe" || cmd === "which") return { status: 0, stdout: "C:\\bin\\whisper-cli.exe", stderr: "", error: null };
      return { status: 0, stdout: "离线 CLI 转写成功", stderr: "", error: null };
    },
  });
  assert.equal(cliRes.ok, true);
  assert.equal(cliRes.text, "离线 CLI 转写成功");

  // 3) Missing Whisper gives actionable hint
  const missing = await transcribeLocalAudio(audioFile, {
    env: {},
    execImpl: () => ({ status: 1, stdout: "", stderr: "not found", error: null }),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, "WHISPER_NOT_FOUND");
  assert.match(String(missing.hint), /doctor/);
  assert.equal(detectLocalWhisperEngine({ env: {}, execImpl: () => ({ status: 1, stdout: "", stderr: "", error: null }) }).available, false);
});

test("selectImageProcessingStrategy routes vision models directly and falls back to OCR for text-only models", () => {
  const vision = selectImageProcessingStrategy({ mimeType: "image/png", modelId: "anthropic/claude-sonnet-4" });
  assert.equal(vision.strategy, "vision_direct");
  assert.equal(vision.fallback, "ocr");

  const textOnly = selectImageProcessingStrategy({ mimeType: "image/jpeg", modelId: "deepseek/deepseek-v4-text", modelSupportsVision: false });
  assert.equal(textOnly.strategy, "ocr_fallback");

  const explicitOcr = selectImageProcessingStrategy({
    mimeType: "image/png",
    modelId: "openai/gpt-5",
    userWantsPureTextExtraction: true,
  });
  assert.equal(explicitOcr.strategy, "ocr_requested");
});
