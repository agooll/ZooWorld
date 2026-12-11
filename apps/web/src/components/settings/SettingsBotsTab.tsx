import { CircleAlert, Globe, LoaderCircle, Mic, Plus, RefreshCw, ShieldAlert, ShieldCheck, Sliders, Sparkles, Trash2, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../shared/api";
import type { BotInfo, BrowserConfig, BrowserProfileMode, EngineInfo, ModelOption, UserSettings } from "../../shared/types";
import { PermissionsMatrix } from "../PermissionsMatrix";
import { displayModelLabel, formatModelCodeTag } from "../uiLayout";
import { SettingRow, SettingsGroup, SettingsLead, SettingsRows } from "./SettingsPrimitives";

export function SettingsBotsTab({
  botName,
  bots,
  botsError,
  engineModels,
  settings,
  saving,
  onRefreshBots,
  onUpdateApprovalMode,
  onUpdateGlobalPermissions,
  onUpdateBrowserConfig,
  onSaved,
}: {
  botName: string;
  bots: BotInfo[] | null;
  botsError: string;
  engineModels?: readonly ModelOption[];
  settings: UserSettings;
  saving: boolean;
  onRefreshBots: () => void;
  onUpdateApprovalMode: (mode: "full" | "ask") => Promise<{ settings: UserSettings; engine: EngineInfo }>;
  onUpdateGlobalPermissions: (next: NonNullable<UserSettings["globalPermissions"]>) => Promise<void>;
  onUpdateBrowserConfig?: (next: BrowserConfig) => Promise<void>;
  onSaved?: (settings: UserSettings, engine: EngineInfo) => void;
}) {
  const isFull = (settings.approvalMode ?? "ask") === "full";
  const currentBrowser = settings.browserConfig;
  const [browserMode, setBrowserMode] = useState<BrowserProfileMode>(currentBrowser?.profileMode ?? "ephemeral");
  const [spaceId, setSpaceId] = useState(currentBrowser?.spaceId ?? "default");
  const [cdpUrl, setCdpUrl] = useState(currentBrowser?.cdpUrl ?? "http://127.0.0.1:9222");
  const [screencast, setScreencast] = useState(currentBrowser?.screencast === true);
  const [autoIsolateSpace, setAutoIsolateSpace] = useState(currentBrowser?.autoIsolateSpace === true);
  const [browserErr, setBrowserErr] = useState("");
  const [extraBusy, setExtraBusy] = useState(false);
  const [extraErr, setExtraErr] = useState("");
  const [pickBackup, setPickBackup] = useState("");
  const [mcpTimeout, setMcpTimeout] = useState(settings.mcpGovernance?.timeoutMs ?? 45_000);
  const [mcpChars, setMcpChars] = useState(settings.mcpGovernance?.maxResultChars ?? 16_000);
  const [idleMins, setIdleMins] = useState(settings.awayDigest?.idleMinutes ?? 60);

  useEffect(() => {
    setBrowserMode(currentBrowser?.profileMode ?? "ephemeral");
    setSpaceId(currentBrowser?.spaceId ?? "default");
    setScreencast(currentBrowser?.screencast === true);
    setAutoIsolateSpace(currentBrowser?.autoIsolateSpace === true);
    if (currentBrowser?.cdpUrl) setCdpUrl(currentBrowser.cdpUrl);
  }, [currentBrowser?.profileMode, currentBrowser?.spaceId, currentBrowser?.cdpUrl, currentBrowser?.screencast, currentBrowser?.autoIsolateSpace]);

  useEffect(() => {
    setMcpTimeout(settings.mcpGovernance?.timeoutMs ?? 45_000);
    setMcpChars(settings.mcpGovernance?.maxResultChars ?? 16_000);
    setIdleMins(settings.awayDigest?.idleMinutes ?? 60);
  }, [settings.mcpGovernance?.timeoutMs, settings.mcpGovernance?.maxResultChars, settings.awayDigest?.idleMinutes]);

  const patchExtra = async (patch: Parameters<typeof api.patchSettings>[0]) => {
    setExtraBusy(true);
    setExtraErr("");
    try {
      const res = await api.patchSettings(patch);
      onSaved?.(res.settings, res.engine);
    } catch (err) {
      setExtraErr(err instanceof Error ? err.message : "保存高级设置失败");
    } finally {
      setExtraBusy(false);
    }
  };

  const saveBrowser = async (
    nextMode = browserMode,
    opts?: { screencast?: boolean; autoIsolateSpace?: boolean },
  ) => {
    if (!onUpdateBrowserConfig) return;
    setBrowserErr("");
    const nextScreencast = opts?.screencast ?? screencast;
    const nextAutoIsolate = opts?.autoIsolateSpace ?? autoIsolateSpace;
    try {
      await onUpdateBrowserConfig({
        profileMode: nextMode,
        ...(nextMode === "space" ? { spaceId: spaceId.trim() || "default" } : {}),
        ...(nextMode === "cdp" ? { cdpUrl: cdpUrl.trim() } : {}),
        ...(nextScreencast ? { screencast: true } : {}),
        ...(nextAutoIsolate ? { autoIsolateSpace: true } : {}),
      });
    } catch (err) {
      setBrowserErr(err instanceof Error ? err.message : "保存受控浏览器配置失败");
    }
  };

  const backupList = settings.backupModels ?? [];
  const availableBackupChoices = (engineModels ?? []).filter(
    (m) => m.executable !== false && !backupList.includes(m.id),
  );
  const sentinel = settings.sentinelGuard ?? { enabled: false, blockExternalSend: true, blockDestructiveShell: true, blockPaymentKeywords: true };
  const voice = settings.voiceConfig ?? { sttEnabled: true, ttsAutoRead: false, language: "zh-CN" };
  const away = settings.awayDigest ?? { enabled: true, idleMinutes: 60, channelIds: [] };
  const busyAll = saving || extraBusy;

  return (
    <>
      <SettingsLead>查看机器人当前模型，并设置全局自动放行或逐项询问权限。</SettingsLead>
      <SettingsGroup
        label="机器人默认模型"
        anchor="bot-models"
        actions={<button type="button" className="settings-inline-button" onClick={onRefreshBots}><RefreshCw size={13} /> 刷新</button>}
        footnote="要修改机器人名称、头像或独立模型，可在工作区左侧的「机器人」面板中调整。"
      >
        <section className="settings-card">
          {botsError && <p className="settings-error" role="alert" style={{ marginTop: 0 }}><CircleAlert size={15} /><span>{botsError}</span></p>}
          {bots === null ? (
            <div className="settings-empty"><LoaderCircle className="spin" size={18} /><span>正在读取机器人列表…</span></div>
          ) : bots.length === 0 ? (
            <div className="settings-empty"><Users size={18} /><span>还没有机器人，可在左侧机器人面板创建。</span></div>
          ) : (
            <ul className="settings-bot-list">
              {bots.map((bot) => (
                <li key={bot.id} className={bot.name === botName ? "is-active" : ""}>
                  <div className="settings-bot-main">
                    <strong>{bot.name}</strong>
                    {bot.system && <span className="settings-pill">系统</span>}
                    {bot.archivedAt && <span className="settings-pill is-warn">已归档</span>}
                    {bot.name === botName && <span className="settings-pill is-accent">当前</span>}
                    {bot.roleDescription && <small>{bot.roleDescription}</small>}
                  </div>
                  <code title={bot.model ? formatModelCodeTag(bot.model) : undefined}>
                    {bot.model ? displayModelLabel(bot.model, engineModels) : "跟随全局默认"}
                  </code>
                </li>
              ))}
            </ul>
          )}
        </section>
      </SettingsGroup>

      <SettingsGroup
        label="受控浏览器引擎与空间"
        anchor="browser-space"
        footnote="无痕隔离适合干净抓取；Space 模式参考 Ego Lite 持久化登录态；外接 CDP 可直接接管本机 Ego Lite、Chrome 或 Edge 的调试端口（仅限 127.0.0.1 / localhost）。"
      >
        <SettingsRows>
          <SettingRow
            icon={Globe}
            tone="blue"
            title="运行模式"
            subtitle="自动复用本机 Edge / Chrome / Ego Lite，也支持切换持久 Space 或外接调试端口"
          >
            <div className="settings-segmented" role="radiogroup" aria-label="受控浏览器运行模式">
              {(["ephemeral", "space", "cdp"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={browserMode === mode}
                  className={browserMode === mode ? "is-active" : ""}
                  disabled={saving}
                  onClick={() => {
                    setBrowserMode(mode);
                    if (mode !== "cdp") void saveBrowser(mode);
                  }}
                >
                  {mode === "ephemeral" ? "无痕隔离" : mode === "space" ? "Space 持久空间" : "外接 CDP"}
                </button>
              ))}
            </div>
          </SettingRow>
          {browserMode === "space" && (
            <SettingRow
              icon={Users}
              tone="teal"
              title="空间标识（Space ID）"
              subtitle="保存在 ~/.zoo-world/browser-spaces/ 下，首次登录后下轮自动沿用登录态"
            >
              <div className="settings-inline-actions">
                <input
                  type="text"
                  value={spaceId}
                  onChange={(e) => setSpaceId(e.target.value)}
                  placeholder="default"
                  style={{ width: 132 }}
                  disabled={saving}
                />
                <button type="button" className="settings-inline-button" disabled={saving} onClick={() => void saveBrowser("space")}>
                  保存
                </button>
              </div>
            </SettingRow>
          )}
          {browserMode === "cdp" && (
            <SettingRow
              icon={Globe}
              tone="amber"
              title="本机 CDP 地址（Ego Lite / Chrome）"
              subtitle="例如以 --remote-debugging-port=9222 启动的本机调试地址"
            >
              <div className="settings-inline-actions">
                <input
                  type="url"
                  value={cdpUrl}
                  onChange={(e) => setCdpUrl(e.target.value)}
                  placeholder="http://127.0.0.1:9222"
                  style={{ width: 196 }}
                  disabled={saving}
                />
                <button type="button" className="settings-inline-button" disabled={saving} onClick={() => void saveBrowser("cdp")}>
                  连接应用
                </button>
              </div>
            </SettingRow>
          )}
          <SettingRow
            icon={Globe}
            tone="teal"
            title="CDP 实时帧流 (Screencast)"
            subtitle="开启后通过 Page.startScreencast 低延迟推流画面，操作更跟手"
          >
            <input
              type="checkbox"
              checked={screencast}
              disabled={busyAll}
              aria-label="开启 CDP 实时帧流"
              onChange={(e) => {
                const next = e.target.checked;
                setScreencast(next);
                void saveBrowser(browserMode, { screencast: next });
              }}
            />
          </SettingRow>
          <SettingRow
            icon={Users}
            tone="slate"
            title="按伙伴 / 群聊自动隔离 Space"
            subtitle="为不同伙伴和群聊分配独立登录态目录，避免 Cookie 串号"
          >
            <input
              type="checkbox"
              checked={autoIsolateSpace}
              disabled={busyAll}
              aria-label="按伙伴或群聊自动隔离浏览器空间"
              onChange={(e) => {
                const next = e.target.checked;
                setAutoIsolateSpace(next);
                void saveBrowser(browserMode, { autoIsolateSpace: next });
              }}
            />
          </SettingRow>
        </SettingsRows>
        {browserErr && <p className="settings-error" role="alert"><CircleAlert size={14} /><span>{browserErr}</span></p>}
      </SettingsGroup>

      <SettingsGroup label="操作权限" anchor="global-permissions">
        <SettingsRows>
          <SettingRow
            icon={ShieldCheck}
            tone={isFull ? "amber" : "teal"}
            title="审批模式"
            subtitle={isFull ? "自动同意所有本地文件、命令和联网操作，不再弹窗确认" : "按下方默认权限及各机器人独立规则询问或放行"}
          >
            <div className="settings-segmented" role="radiogroup" aria-label="全局权限放行模式">
              <button
                type="button"
                role="radio"
                aria-checked={isFull}
                className={isFull ? "is-active" : ""}
                disabled={saving}
                onClick={() => { if (!isFull) void onUpdateApprovalMode("full"); }}
              >
                全部自动放行
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={!isFull}
                className={!isFull ? "is-active" : ""}
                disabled={saving}
                onClick={() => { if (isFull) void onUpdateApprovalMode("ask"); }}
              >
                按规则询问
              </button>
            </div>
          </SettingRow>
        </SettingsRows>
        <section className="settings-card">
          <PermissionsMatrix
            scope="global"
            globalPermissions={settings.globalPermissions}
            busy={saving}
            onChangeGlobal={onUpdateGlobalPermissions}
          />
        </section>
      </SettingsGroup>

      <SettingsGroup
        label="备用推理模型兜底链 (Backup Failover)"
        anchor="backup-models"
        footnote="当主模型遭遇限流、超时或 5xx 临时故障（且尚未产生正文或工具输出）时，自动按顺序切换最多 3 个备用模型重试。"
      >
        <section className="settings-card">
          <div className="backup-model-row">
            <select
              value={pickBackup}
              disabled={busyAll || backupList.length >= 3 || availableBackupChoices.length === 0}
              onChange={(e) => setPickBackup(e.target.value)}
              aria-label="选择备用兜底模型"
            >
              <option value="">{backupList.length >= 3 ? "已达上限（3 个）" : "选择要加入的备用模型…"}</option>
              {availableBackupChoices.map((m) => (
                <option key={m.id} value={m.id}>{displayModelLabel(m.id, engineModels)}</option>
              ))}
            </select>
            <button
              type="button"
              className="settings-inline-button"
              disabled={busyAll || !pickBackup || backupList.length >= 3}
              onClick={() => {
                const next = [...backupList, pickBackup].slice(0, 3);
                setPickBackup("");
                void patchExtra({ backupModels: next });
              }}
            >
              <Plus size={13} /> 添加
            </button>
          </div>
          {backupList.length === 0 ? (
            <p className="settings-muted" style={{ margin: "8px 0 0" }}>暂未配置备用模型。</p>
          ) : (
            <ol className="backup-model-list">
              {backupList.map((id, idx) => (
                <li key={id}>
                  <span>{idx + 1}. {displayModelLabel(id, engineModels)}</span>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`移除备用模型 ${id}`}
                    disabled={busyAll}
                    onClick={() => void patchExtra({ backupModels: backupList.filter((x) => x !== id) })}
                  >
                    <Trash2 size={13} />
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
      </SettingsGroup>

      <SettingsGroup
        label="Sentinel 高危红线护栏"
        anchor="sentinel-guard"
        footnote="参考 Meta Muse Sentinel：即便开启「全部自动放行」，命中红线仍强制弹出人工确认卡。"
      >
        <SettingsRows>
          <SettingRow
            icon={ShieldAlert}
            tone={sentinel.enabled ? "amber" : "slate"}
            title="启用 Sentinel 高危拦截"
            subtitle="在全部自动放行模式下守住最后一道防线"
          >
            <input
              type="checkbox"
              checked={sentinel.enabled}
              disabled={busyAll}
              onChange={(e) => void patchExtra({
                sentinelGuard: {
                  enabled: e.target.checked,
                  blockExternalSend: sentinel.blockExternalSend !== false,
                  blockDestructiveShell: sentinel.blockDestructiveShell !== false,
                  blockPaymentKeywords: sentinel.blockPaymentKeywords !== false,
                },
              })}
            />
          </SettingRow>
          {sentinel.enabled && (
            <>
              <SettingRow icon={ShieldCheck} tone="amber" title="拦截外部发送 (send_out)" subtitle="发邮件、发消息、Webhook 外发前强制确认">
                <input
                  type="checkbox"
                  checked={sentinel.blockExternalSend !== false}
                  disabled={busyAll}
                  onChange={(e) => void patchExtra({ sentinelGuard: { ...sentinel, blockExternalSend: e.target.checked } })}
                />
              </SettingRow>
              <SettingRow icon={ShieldCheck} tone="amber" title="拦截破坏性命令" subtitle="如 git push --force、rm -rf /、DROP TABLE 等">
                <input
                  type="checkbox"
                  checked={sentinel.blockDestructiveShell !== false}
                  disabled={busyAll}
                  onChange={(e) => void patchExtra({ sentinelGuard: { ...sentinel, blockDestructiveShell: e.target.checked } })}
                />
              </SettingRow>
              <SettingRow icon={ShieldCheck} tone="amber" title="拦截支付 / 转账关键词" subtitle="检测到付款、结账、转账、下单指令时强制确认">
                <input
                  type="checkbox"
                  checked={sentinel.blockPaymentKeywords !== false}
                  disabled={busyAll}
                  onChange={(e) => void patchExtra({ sentinelGuard: { ...sentinel, blockPaymentKeywords: e.target.checked } })}
                />
              </SettingRow>
            </>
          )}
        </SettingsRows>
      </SettingsGroup>

      <SettingsGroup label="语音交互、MCP 预算与经验共享" anchor="extras-governance">
        <SettingsRows>
          <SettingRow icon={Mic} tone="blue" title="语音听写输入 (STT)" subtitle="在对话输入框与桌面灵动岛显示麦克风按钮">
            <input
              type="checkbox"
              checked={voice.sttEnabled !== false}
              disabled={busyAll}
              onChange={(e) => void patchExtra({ voiceConfig: { ...voice, sttEnabled: e.target.checked } })}
            />
          </SettingRow>
          <SettingRow icon={Mic} tone="teal" title="识别与朗读语言" subtitle="用于语音听写与消息 TTS 朗读">
            <select
              value={voice.language || "zh-CN"}
              disabled={busyAll}
              onChange={(e) => void patchExtra({ voiceConfig: { ...voice, language: e.target.value } })}
            >
              <option value="zh-CN">中文 (zh-CN)</option>
              <option value="en-US">English (en-US)</option>
              <option value="ja-JP">日本語 (ja-JP)</option>
            </select>
          </SettingRow>
          <SettingRow icon={Sparkles} tone="violet" title="跨伙伴共享 /learn 经验" subtitle="允许所有伙伴复用你在学习模式沉淀的通用技能规则">
            <input
              type="checkbox"
              checked={settings.shareLearnedSkills !== false}
              disabled={busyAll}
              onChange={(e) => void patchExtra({ shareLearnedSkills: e.target.checked })}
            />
          </SettingRow>
          <SettingRow icon={Sliders} tone="slate" title="MCP 调用超时 / 返回预算" subtitle="超时 5000–180000ms，返回字符上限 1000–40000">
            <div className="settings-inline-actions">
              <input
                type="number"
                min={5000}
                max={180000}
                step={5000}
                value={mcpTimeout}
                style={{ width: 84 }}
                disabled={busyAll}
                aria-label="MCP 超时毫秒"
                onChange={(e) => setMcpTimeout(Number(e.target.value) || 45_000)}
              />
              <input
                type="number"
                min={1000}
                max={40000}
                step={1000}
                value={mcpChars}
                style={{ width: 78 }}
                disabled={busyAll}
                aria-label="MCP 返回字符上限"
                onChange={(e) => setMcpChars(Number(e.target.value) || 16_000)}
              />
              <button
                type="button"
                className="settings-inline-button"
                disabled={busyAll}
                onClick={() => void patchExtra({
                  mcpGovernance: {
                    timeoutMs: Math.max(5000, Math.min(180_000, mcpTimeout)),
                    maxResultChars: Math.max(1000, Math.min(40_000, mcpChars)),
                  },
                })}
              >
                保存
              </button>
            </div>
          </SettingRow>
          <SettingRow icon={Sparkles} tone="blue" title="离开摘要空闲阈值（分钟）" subtitle="可在「总览中心」随时手动生成最近进展摘要">
            <div className="settings-inline-actions">
              <input
                type="checkbox"
                checked={away.enabled}
                disabled={busyAll}
                aria-label="启用离开摘要"
                onChange={(e) => void patchExtra({ awayDigest: { ...away, enabled: e.target.checked, idleMinutes: idleMins } })}
              />
              <input
                type="number"
                min={10}
                max={1440}
                value={idleMins}
                style={{ width: 72 }}
                disabled={busyAll}
                onChange={(e) => setIdleMins(Number(e.target.value) || 60)}
              />
              <button
                type="button"
                className="settings-inline-button"
                disabled={busyAll}
                onClick={() => void patchExtra({ awayDigest: { ...away, idleMinutes: Math.max(10, Math.min(1440, idleMins)) } })}
              >
                保存
              </button>
            </div>
          </SettingRow>
        </SettingsRows>
        {extraErr && <p className="settings-error" role="alert"><CircleAlert size={14} /><span>{extraErr}</span></p>}
      </SettingsGroup>
    </>
  );
}
