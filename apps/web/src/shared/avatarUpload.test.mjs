import assert from "node:assert/strict";
import test from "node:test";
import { isAnimatedImageFile, prepareAvatarUpload } from "./storeHelpers.ts";

test("isAnimatedImageFile detects GIF, APNG acTL, and animated WebP ANIM chunks", async () => {
  const gif = new File([new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])], "cat.gif", { type: "image/gif" });
  assert.equal(await isAnimatedImageFile(gif), true);

  // WebP with RIFF....WEBP....ANIM
  const animWebpBytes = new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBPANIM\x00\x00");
  const animWebp = new File([animWebpBytes], "owl.webp", { type: "image/webp" });
  assert.equal(await isAnimatedImageFile(animWebp), true);

  const staticWebpBytes = new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBPVP8 \x00\x00");
  const staticWebp = new File([staticWebpBytes], "static.webp", { type: "image/webp" });
  assert.equal(await isAnimatedImageFile(staticWebp), false);

  // PNG with acTL chunk -> APNG
  const apngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x61, 0x63, 0x54, 0x4c]);
  const apng = new File([apngBytes], "fox.png", { type: "image/png" });
  assert.equal(await isAnimatedImageFile(apng), true);
});

test("prepareAvatarUpload preserves animated images verbatim and guards size/type", async () => {
  const animWebpBytes = new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBPANIMframe");
  const animWebp = new File([animWebpBytes], "dance.webp", { type: "" });
  const prepared = await prepareAvatarUpload(animWebp);
  assert.equal(prepared.animated, true);
  assert.equal(prepared.mimeType, "image/webp");
  assert.ok(prepared.dataUrl.startsWith("data:image/webp;base64,"));

  const oversizedGif = new File([new Uint8Array(2 * 1024 * 1024 + 1)], "huge.gif", { type: "image/gif" });
  await assert.rejects(() => prepareAvatarUpload(oversizedGif), /2 MB/);

  const badType = new File(["hello"], "notes.txt", { type: "text/plain" });
  await assert.rejects(() => prepareAvatarUpload(badType), /GIF/);
});
