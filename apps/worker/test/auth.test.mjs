import test from "node:test";
import assert from "node:assert/strict";
import { authorize, authorizeDaemon, localDevelopment, session, validOrigin } from "../src/auth.ts";

const env = {
  USER_TOKEN: "fixture-user-secret-of-at-least-32-characters",
  DAEMON_TOKEN: "fixture-daemon-secret-of-at-least-32-chars",
  ALLOW_LOCAL_DEV: "false",
};
test("production rejects missing/invalid credentials, accepts bearer and signed session", async () => {
  const url = "https://aster.example/api/bootstrap";
  assert.equal(await authorize(new Request(url), env), false);
  assert.equal(await authorize(new Request(url, { headers: { authorization: `Bearer ${env.USER_TOKEN}` } }), env), true);
  const login = await session(new Request("https://aster.example/api/session", { method: "POST", body: JSON.stringify({ token: env.USER_TOKEN }) }), env);
  const cookie = login.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  assert.match(cookie, /Secure/);
  assert.equal(await authorize(new Request(url, { headers: { cookie } }), env), true);
  assert.equal(await authorize(new Request(url, { headers: { cookie: cookie.replace("aster_session=", "aster_session=0") } }), env), false);
  assert.equal(await authorize(new Request(url, { headers: { cookie } }), { ...env, USER_TOKEN: env.USER_TOKEN + "rotated" }), false);
  assert.equal(await authorize(new Request(url), {}), false);
});

test("daemon credentials are checked separately and never accept the user token", async () => {
  const url = "https://aster.example/api/attachments/abc";
  assert.equal(await authorizeDaemon(new Request(url), env), false);
  assert.equal(await authorizeDaemon(new Request(url, { headers: { authorization: `Bearer ${env.DAEMON_TOKEN}` } }), env), true);
  assert.equal(await authorizeDaemon(new Request(url, { headers: { authorization: `Bearer ${env.USER_TOKEN}` } }), env), false);
  assert.equal(await authorizeDaemon(new Request(url, { headers: { authorization: "Bearer short" } }), { ...env, DAEMON_TOKEN: "short" }), false);
  // 本地免登录只影响受信任的本机开发请求，不是 daemon 密钥的替代品。
  assert.equal(await authorizeDaemon(new Request("http://127.0.0.1/api/attachments/abc"), { ALLOW_LOCAL_DEV: "true" }), true);
});

test("local bypass requires explicit config and loopback; cross-site requests are denied", () => {
  assert.equal(localDevelopment(new Request("http://127.0.0.1/api/bootstrap"), { ALLOW_LOCAL_DEV: "true" }), true);
  assert.equal(localDevelopment(new Request("https://aster.example/api/bootstrap"), { ALLOW_LOCAL_DEV: "true" }), false);
  assert.equal(validOrigin(new Request("https://aster.example/api/threads", { headers: { origin: "https://evil.example" } }), env), false);
  assert.equal(validOrigin(new Request("https://aster.example/api/threads", { headers: { origin: "https://aster.example" } }), env), true);
});
