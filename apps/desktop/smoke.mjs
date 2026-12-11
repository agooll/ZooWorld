import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Runs only with an explicit test user-data directory; never touches normal desktop history.
export async function smoke({ window, app, directory, pids, mode, origin, actionCounts, secretValues = [] }) {
  const evaluate = (expression) => window.webContents.executeJavaScript(expression);
  const result = { ok: false, mode, origin, pids, actionCounts };
  const waitFor = async (probe, timeout) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try { if (await probe()) return true; } catch { /* 页面仍在加载。 */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  };
  try {
    const ready = await waitFor(async () => {
      const bootstrap = await evaluate("fetch('/api/bootstrap').then(r=>r.json())");
      return Boolean(bootstrap.daemon?.online);
    }, 25000);
    assert.equal(ready, true, "daemon did not come online");
    const bootstrap = await evaluate("fetch('/api/bootstrap').then(r=>r.json())");
    assert.equal(bootstrap.daemon.online, true);
    assert.equal(await evaluate("typeof window.require"), "undefined");
    const info = await evaluate("window.asterDesktop.getInfo()");

    if (mode === "remote") {
      assert.equal(info.mode, "remote");
      assert.equal(info.origin, origin);
      assert.equal(info.workspace, undefined, "远端 getInfo 不应返回本机 workspace");
      assert.equal(info.dataDirectory, undefined, "远端 getInfo 不应返回本机数据目录");
      assert.equal(pids.service, null, "远端模式不应启动本地 Worker");
      assert.equal(existsSync(join(directory, "state")), false, "远端模式不应创建本地 state");

      // 敏感 IPC 必须由主进程硬拒绝，而不是仅隐藏按钮。
      for (const method of ["chooseWorkspace", "openDataDirectory", "restart"]) {
        await assert.rejects(evaluate(`window.asterDesktop.${method}()`), /不允许|敏感/, `${method} 应被拒绝`);
      }
      await assert.rejects(evaluate("window.asterDesktop.apiKeys.status()"), /不允许|敏感|桌面本地/, "apiKeys.status 在远端应被拒绝");
      await assert.rejects(evaluate("window.asterDesktop.apiKeys.set('smoke-prof', 'sk-remote-reject')"), /不允许|敏感|桌面本地/, "apiKeys.set 在远端应被拒绝");
      await assert.rejects(evaluate("window.asterDesktop.apiKeys.remove('smoke-prof')"), /不允许|敏感|桌面本地/, "apiKeys.remove 在远端应被拒绝");
      assert.equal(existsSync(join(directory, "api-keys.v1.json")), false, "远端模式不应创建 api-keys.v1.json");
      for (const name of ["chooseWorkspace", "openDataDirectory", "restart", "openExternal"]) {
        assert.equal(actionCounts[name], 0, `远端模式不应执行本机动作：${name}`);
      }
      assert.equal(await evaluate("Boolean(document.querySelector('.desktop-actions'))"), false);
      assert.match(await evaluate("document.querySelector('.desktop-controls')?.textContent || ''"), /远端桌面/);
      const badge = await evaluate("document.querySelector('.source-badge')?.textContent || ''");
      assert.match(badge, /远端/);
      assert.ok(badge.includes(new URL(origin).host), `来源徽标应显示 host：${badge}`);

      // 弹窗策略必须真实执行：主页面脚本与同源子 frame 的自动 window.open 都拒绝，
      // 且不产生任何系统浏览器调用。windowOpen* 计数由生产 setWindowOpenHandler 递增。
      assert.equal(await evaluate("window.open('https://example.com/__script_popup', '_blank') === null"), true);
      await evaluate(`(async () => {
        const frame = document.createElement('iframe');
        frame.src = '/__test/popup';
        document.body.appendChild(frame);
        await new Promise((resolveWait) => setTimeout(resolveWait, 900));
        // 若 Chromium 拦截了页面内自动弹窗，再从子 frame 上下文触发同一条生产策略。
        frame.contentWindow?.open('https://example.com/__subframe_popup', '_blank');
        await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      })()`);
      assert.ok(actionCounts.windowOpenRequests >= 2, `弹窗策略应实际执行至少两次，实际 ${actionCounts.windowOpenRequests}`);
      assert.equal(actionCounts.windowOpenExternal, 0, "远端弹窗不得放行到系统浏览器");
      assert.equal(actionCounts.openExternal, 0, "远端弹窗不得产生宿主打开动作");
      result.windowOpen = { requests: actionCounts.windowOpenRequests, external: actionCounts.windowOpenExternal };
      // 同源子 frame 即使拿到桥也必须因不是主 frame 被拒绝（若 preload 未注入则记录 no-bridge）。
      result.subframe = await evaluate(`(async () => {
        const frame = document.createElement('iframe');
        frame.src = '/__test/subframe';
        document.body.appendChild(frame);
        await new Promise((resolve) => setTimeout(resolve, 800));
        if (!frame.contentWindow?.asterDesktop) return 'no-bridge';
        try { await frame.contentWindow.asterDesktop.getInfo(); return 'allowed'; } catch { return 'rejected'; }
      })()`);
      assert.notEqual(result.subframe, "allowed", "同源子 frame 不应通过主 frame 校验");

      // 跨源子 frame 导航必须阻止，外部服务请求计数由父进程核对。
      await evaluate(`(async () => {
        const frame = document.createElement('iframe');
        frame.src = '/__test/frame?target=' + encodeURIComponent(${JSON.stringify(process.env.ASTER_DESKTOP_SMOKE_EXTERNAL ?? "")});
        document.body.appendChild(frame);
        await new Promise((resolve) => setTimeout(resolve, 900));
      })()`);

      // 同源 302 应允许；跨源 302 与跨源主 frame 导航必须失败关闭。
      const before = await evaluate("location.href");
      await evaluate(`location.href = ${JSON.stringify(`${origin}/__test/redirect-same`)}`);
      const stayed = await waitFor(async () => {
        const href = await evaluate("location.href");
        return href.startsWith(origin) && href !== `${origin}/__test/redirect-same`;
      }, 8000);
      result.redirectHref = await evaluate("location.href").catch((error) => `ERR:${error.message}`);
      assert.equal(stayed, true, `同源 302 后应回到固定来源：${before}，实际 ${result.redirectHref}`);

      const beforeExternalRedirect = await evaluate("location.href");
      await evaluate(`location.href = ${JSON.stringify(`${origin}/__test/redirect-external`)}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
      result.externalRedirectHref = await evaluate("location.href").catch(() => "ERR");
      assert.ok(result.externalRedirectHref.startsWith(origin), `跨源 302 不应改变窗口来源：${result.externalRedirectHref}`);
      assert.equal(result.externalRedirectHref, beforeExternalRedirect, "跨源 302 后应停留在原页面");

      await evaluate(`location.href = 'https://example.com/'`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 800));
      result.externalNavigationHref = await evaluate("location.href").catch(() => "ERR");
      assert.ok(result.externalNavigationHref.startsWith(origin), `跨源导航不应改变窗口来源：${result.externalNavigationHref}`);
      assert.equal(actionCounts.windowOpenExternal, 0, "跨源导航/302 不得触发系统浏览器");
      assert.equal(actionCounts.openExternal, 0, "跨源导航/302 不得产生宿主打开动作");

      // 页面在远端模式下创建合成会话，父进程用另一个客户端读取同一历史。
      const created = await evaluate(`(async () => {
        const response = await fetch('/api/threads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        const { thread } = await response.json();
        await fetch('/api/threads/' + thread.id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'REMOTE_SHARED_FIXTURE' }) });
        return thread.id;
      })()`);
      result.threadId = created;
    } else {
      assert.equal(info.dataDirectory, directory);
      assert.equal(info.mode, "local");
      const modelsReady = await waitFor(async () => {
        const b = await evaluate("fetch('/api/bootstrap').then(r=>r.json())");
        return Array.isArray(b.engine?.models) && b.engine.models.length > 0;
      }, 20000);
      assert.equal(modelsReady, true, "模型目录未在预期时间内就绪");
      const catalogBootstrap = await evaluate("fetch('/api/bootstrap').then(r=>r.json())");
      const modelMarkerPath = join(directory, "smoke-selected-model.txt");
      const previousBeforeModel = catalogBootstrap.threads.find((thread) => thread.title === "DESKTOP_PERSIST_FIXTURE");
      if (!previousBeforeModel) {
        const acpModels = catalogBootstrap.engine.models.filter((m) => m.engine === "acp");
        const preferredChoice = acpModels.find((m) => m.id !== catalogBootstrap.engine.daemonDefaultModel)
          ?? acpModels[0]
          ?? catalogBootstrap.engine.models[0];
        assert.ok(preferredChoice?.id, "必须存在至少一个可选模型用于持久化验证");
        const savedSettings = await evaluate(`fetch('/api/settings', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userPreferredDefaultModel: ${JSON.stringify(preferredChoice.id)} })
        }).then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || r.status); return d; })`);
        assert.equal(savedSettings.settings?.userPreferredDefaultModel, preferredChoice.id);
        assert.equal(savedSettings.engine?.defaultModel, preferredChoice.id);
        writeFileSync(modelMarkerPath, preferredChoice.id, "utf8");
        result.selectedModel = preferredChoice.id;
      } else {
        assert.equal(existsSync(modelMarkerPath), true, "重启后缺少 Launch 1 保存的明确模型记录");
        const expectedModelId = readFileSync(modelMarkerPath, "utf8").trim();
        assert.ok(expectedModelId.length > 0, "保存的明确模型标识不能为空");
        assert.equal(catalogBootstrap.settings?.userPreferredDefaultModel, expectedModelId, "本地保存的明确模型选择必须在重启后保持");
        assert.equal(catalogBootstrap.engine?.preferredDefaultModel, expectedModelId, "重启后 preferredDefaultModel 必须保持");
        assert.equal(catalogBootstrap.engine?.defaultModel, expectedModelId, "重启后 defaultModel 必须保持为本地保存的选择");
        assert.equal(
          catalogBootstrap.engine.models.some((m) => m.id === expectedModelId),
          true,
          `重启后保存的模型 ${expectedModelId} 必须在当前可用模型目录中有效`,
        );
        assert.equal(previousBeforeModel.model, expectedModelId, "持久化会话的明确模型选择必须在重启后保持");
        result.selectedModel = expectedModelId;
        result.modelPersisted = true;
      }

      const keyStatus = await evaluate("window.asterDesktop.apiKeys.status()");
      result.apiKeysAvailable = Boolean(keyStatus.available);
      if (keyStatus.available) {
        const synthKey = "sk-desktop-smoke-synthetic-1234567890";
        secretValues.push(synthKey);
        const createdProfile = await evaluate(`fetch('/api/api-profiles', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Smoke Local Keychain',
            protocol: 'openai-compatible',
            baseUrl: 'https://api.example.com/v1',
            models: [{ id: 'smoke-gpt', label: 'Smoke GPT' }],
            authMode: 'desktop_keychain',
            enabled: true
          })
        }).then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || r.status); return d.profile; })`);
        const afterSet = await evaluate(`window.asterDesktop.apiKeys.set(${JSON.stringify(createdProfile.id)}, ${JSON.stringify(synthKey)})`);
        assert.equal(afterSet.statusByProfile?.[createdProfile.id]?.configured, true);
        assert.equal(afterSet.statusByProfile?.[createdProfile.id]?.needsReauth, false);
        assert.equal(JSON.stringify(afterSet).includes(synthKey), false, "IPC 状态返回不得包含明文密钥");
        const keyFileRaw = readFileSync(join(directory, "api-keys.v1.json"), "utf8");
        assert.equal(keyFileRaw.includes(synthKey), false, "api-keys.v1.json 不得包含明文密钥");

        const syncedToDaemon = await waitFor(async () => {
          const b = await evaluate("fetch('/api/bootstrap').then(r=>r.json())");
          const model = b.engine?.models?.find((m) => m.apiProfileId === createdProfile.id);
          return Boolean(model?.executable);
        }, 10000);
        assert.equal(syncedToDaemon, true, "Desktop Local safeStorage 密钥应热同步至 Daemon");

        const afterDelete = await evaluate(`window.asterDesktop.apiKeys.remove(${JSON.stringify(createdProfile.id)})`);
        assert.equal(afterDelete.statusByProfile?.[createdProfile.id]?.configured, false);
        const unsynced = await waitFor(async () => {
          const b = await evaluate("fetch('/api/bootstrap').then(r=>r.json())");
          const model = b.engine?.models?.find((m) => m.apiProfileId === createdProfile.id);
          return model ? model.executable === false : true;
        }, 10000);
        assert.equal(unsynced, true, "清除本地密钥后 Daemon 应立即标记模型不可执行");

        await evaluate(`fetch('/api/api-profiles/' + ${JSON.stringify(createdProfile.id)}, { method: 'DELETE' })`);
        result.apiKeySafeStorageRoundtrip = true;
      }

      const previous = catalogBootstrap.threads.find((thread) => thread.title === "DESKTOP_PERSIST_FIXTURE");
      if (!previous) await evaluate(`(async()=>{const {thread}=await fetch('/api/threads',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(r=>r.json());await fetch('/api/threads/'+thread.id,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({title:'DESKTOP_PERSIST_FIXTURE',model:${JSON.stringify(result.selectedModel)}})});})()`);
      result.previous = Boolean(previous);
      result.persisted = Boolean(previous);
      if (process.env.ASTER_DESKTOP_SMOKE_LIVE === "1") {
        const id = bootstrap.activeThreadId;
        await evaluate(`fetch('/api/threads/${id}/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'这是桌面版联调，不使用工具，仅回复 ASTER_DESKTOP_OK'})}).then(r=>r.json())`);
        const until = Date.now() + 120000;
        while (Date.now() < until) {
          const history = await evaluate(`fetch('/api/threads/${id}/messages').then(r=>r.json())`);
          if (history.latestTurn?.status === "failed") throw Error(history.latestTurn.error);
          if (!history.activeTurn && history.messages.some((message) => message.role === "assistant" && message.text.includes("ASTER_DESKTOP_OK"))) { result.live = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        assert.equal(result.live, true, "Desktop real model response timed out");
      }
    }

    const html = await evaluate("document.documentElement.outerHTML");
    const infoJson = JSON.stringify(info);
    for (const secret of secretValues) {
      assert.equal(html.includes(secret), false, "敏感 token 不应出现在页面 DOM");
      assert.equal(infoJson.includes(secret), false, "敏感 token 不应出现在桥返回值");
    }
    writeFileSync(join(directory, "desktop.png"), (await window.webContents.capturePage()).toPNG());
    result.ok = true;
    writeFileSync(join(directory, "result.json"), JSON.stringify(result, null, 2));
  } catch (error) {
    result.error = error.message;
    writeFileSync(join(directory, "result.json"), JSON.stringify(result, null, 2));
  } finally { app.quit(); }
}
