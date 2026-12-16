import { Check, Copy, Database, Download, Globe, KeyRound, Laptop, LoaderCircle, QrCode, Smartphone, Square, Upload, Wifi } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, readableError } from "../../shared/api";
import { usePwaInstall } from "../../hooks/usePwaInstall";
import type { DaemonStatus } from "../../shared/types";
import { encodeQrMatrix } from "../qrCode";
import { SettingRow, SettingsGroup, SettingsLead, SettingsRows } from "./SettingsPrimitives";

type QrSvgState =
  | { ok: true; origin: string; payloadText: string; viewSize: number; pathData: string }
  | { ok: false; reason: string };

type QrPayloadFormat = "url" | "json";

function isPrivateLanHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "127.0.0.1") return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  const m = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(hostname);
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

function normalizeHttpsOriginInput(raw: string): { ok: true; origin: string } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "填写 HTTPS 域名或点击下方局域网 IP 即可生成二维码" };
  try {
    const parsed = new URL(trimmed);
    const allowedHttp = parsed.protocol === "http:" && isPrivateLanHost(parsed.hostname);
    if (parsed.protocol !== "https:" && !allowedHttp) {
      return { ok: false, reason: "公网仅支持 https://；局域网可使用 http://192.168.x.x:端口" };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: "地址中不能包含账号或密码" };
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return { ok: false, reason: "请只填写根地址（例如 https://agent.example.com 或 http://192.168.1.10:8787）" };
    }
    return { ok: true, origin: parsed.origin };
  } catch {
    return { ok: false, reason: "格式不正确，请输入完整访问地址" };
  }
}

function buildQrSvgState(
  qrInput: string,
  pairCode?: string,
  format: QrPayloadFormat = "url",
  extraUrls: readonly string[] = [],
): QrSvgState {
  const checked = normalizeHttpsOriginInput(qrInput);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const payloadText = pairCode
    ? format === "json"
      ? JSON.stringify({ code: pairCode, urls: [...new Set([checked.origin, ...extraUrls])].slice(0, 4) })
      : `${checked.origin}/?pair=${encodeURIComponent(pairCode)}`
    : checked.origin;
  try {
    const matrix = encodeQrMatrix(payloadText);
    const size = matrix.length;
    const quiet = 4;
    const viewSize = size + quiet * 2;
    const parts: string[] = [];
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (matrix[r]![c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
    return {
      ok: true,
      origin: checked.origin,
      payloadText,
      viewSize,
      pathData: parts.join(""),
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "生成二维码失败" };
  }
}

function tunnelSubtitleText(tunnel: DesktopTunnelStatus | null) {
  if (tunnel?.status === "running" && tunnel.publicUrl) return <code>{tunnel.publicUrl}</code>;
  if (tunnel?.status === "error" && tunnel.error) return tunnel.error;
  return tunnel?.available ? "生成临时 HTTPS 地址，方便手机扫码访问" : "需先安装 cloudflared 命令行工具";
}

function CloudflareTunnelRow({
  tunnel,
  busy,
  onToggle,
}: {
  tunnel: DesktopTunnelStatus | null;
  busy: boolean;
  onToggle: () => void;
}) {
  const running = tunnel?.status === "running";
  return (
    <SettingRow icon={Globe} tone="blue" title="临时公网访问（Cloudflare）" subtitle={tunnelSubtitleText(tunnel)}>
      <button
        type="button"
        className={`settings-inline-button ${running ? "" : "is-primary"}`}
        onClick={onToggle}
        disabled={busy}
      >
        {busy
          ? <><LoaderCircle size={13} className="spin" /> 处理中…</>
          : running
            ? <><Square size={13} /> 停止</>
            : <><Globe size={13} /> 开启临时地址</>}
      </button>
    </SettingRow>
  );
}

function MobileQrCard({
  qrInput,
  qrState,
  copied,
  netInfo,
  pairBusy,
  pairRemainingSec,
  pairError,
  qrFormat,
  onChangeFormat,
  onGeneratePairCode,
  onChangeInput,
  onCopy,
}: {
  qrInput: string;
  qrState: QrSvgState;
  copied: boolean;
  netInfo: DesktopNetworkInfo | null;
  pairBusy: boolean;
  pairRemainingSec: number;
  pairError: string;
  qrFormat: QrPayloadFormat;
  onChangeFormat: (format: QrPayloadFormat) => void;
  onGeneratePairCode: () => void;
  onChangeInput: (value: string) => void;
  onCopy: () => void;
}) {
  return (
    <section className="settings-card">
      <div className="qr-pairing-box" style={{ marginTop: 0 }}>
        <div className="qr-pairing-controls">
          <label className="qr-pairing-input-label">
            <span>HTTPS 或局域网访问地址</span>
            <input
              type="url"
              value={qrInput}
              onChange={(event) => onChangeInput(event.target.value)}
              placeholder="https://aster.your-domain.example 或 http://192.168.1.10:8787"
            />
          </label>
          <div className="qr-pairing-actions">
            <button
              type="button"
              className="settings-inline-button is-primary"
              disabled={pairBusy || !qrState.ok}
              onClick={onGeneratePairCode}
            >
              {pairBusy ? <LoaderCircle size={13} className="spin" /> : <KeyRound size={13} />}
              {pairRemainingSec > 0 ? `刷新免密配对码 (${pairRemainingSec}s)` : "生成 5 分钟免密配对码"}
            </button>
            <button type="button" className="settings-inline-button" disabled={!qrState.ok} onClick={onCopy}>
              {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "已复制" : "复制内容"}
            </button>
            {pairRemainingSec > 0 && (
              <button
                type="button"
                className="settings-inline-button"
                onClick={() => onChangeFormat(qrFormat === "url" ? "json" : "url")}
                title="切换手机相机直扫链接（URL）或原生手机 App JSON 配对载荷"
              >
                {qrFormat === "url" ? "模式：相机扫码链接" : "模式：App JSON 载荷"}
              </button>
            )}
          </div>
          {pairError && <p className="settings-error" style={{ margin: "4px 0 0" }}>{pairError}</p>}
          <p className="settings-muted">
            {pairRemainingSec > 0
              ? `已嵌入一次性免密配对码（剩余 ${pairRemainingSec} 秒，扫码一次即自动登录并立即失效）。`
              : "点击上方「生成 5 分钟免密配对码」后用手机扫码，可免手输访问口令直接登录。"}
          </p>
          {netInfo && netInfo.lanAddresses.length > 0 && (
            <div className="qr-lan-pills">
              <span className="settings-muted"><Wifi size={12} /> 局域网一键生成二维码：</span>
              {netInfo.lanAddresses.map((ip) => {
                let port = "";
                try { port = new URL(netInfo.origin).port; } catch { /* ignore */ }
                const lanUrl = `http://${ip}${port ? `:${port}` : ""}`;
                return (
                  <button
                    key={ip}
                    type="button"
                    className={`settings-inline-button ${qrInput === lanUrl ? "is-active" : ""}`}
                    onClick={() => onChangeInput(lanUrl)}
                    title={`点击为 ${lanUrl} 生成同 Wi-Fi 扫码二维码`}
                  >
                    {ip}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="qr-pairing-preview">
          {qrState.ok ? (
            <svg
              className="qr-pairing-svg"
              viewBox={`0 0 ${qrState.viewSize} ${qrState.viewSize}`}
              role="img"
              aria-label={`移动端配对二维码：${qrState.origin}`}
            >
              <rect width={qrState.viewSize} height={qrState.viewSize} fill="#ffffff" rx="2" />
              <path d={qrState.pathData} fill="#111318" />
            </svg>
          ) : (
            <div className="qr-pairing-placeholder">
              <QrCode size={26} />
              <span>{qrState.reason}</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function SnapshotBackupGroup({
  daemonOnline,
  syncStatus,
  syncError,
  syncBusy,
  importRef,
  onExport,
  onImport,
}: {
  daemonOnline: boolean;
  syncStatus: string;
  syncError: string;
  syncBusy: boolean;
  importRef: React.RefObject<HTMLInputElement | null>;
  onExport: () => void;
  onImport: (file: File) => void;
}) {
  const feedbackMessage = syncStatus
    ? <p className="settings-success" style={{ margin: 0 }}>{syncStatus}</p>
    : syncError
      ? <p className="settings-error" style={{ margin: 0 }}>{syncError}</p>
      : undefined;

  return (
    <SettingsGroup label="数据备份与状态">
      <SettingsRows>
        <SettingRow
          icon={Database}
          tone="violet"
          title="状态快照"
          subtitle="在桌面与网页端之间迁移会话、记忆与机器人设定（不含密钥）"
          message={feedbackMessage}
        >
          <div className="settings-inline-actions">
            <button type="button" className="settings-inline-button" onClick={onExport} disabled={syncBusy}>
              <Download size={13} /> 导出
            </button>
            <button type="button" className="settings-inline-button" onClick={() => importRef.current?.click()} disabled={syncBusy}>
              <Upload size={13} /> 导入
            </button>
            <input
              ref={importRef}
              type="file"
              accept="application/json,.json"
              style={{ display: "none" }}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) onImport(file);
              }}
            />
          </div>
        </SettingRow>
        <SettingRow
          icon={Laptop}
          tone={daemonOnline ? "green" : "slate"}
          title="本机执行端"
          subtitle="手机远程使用电脑上的文件与命令时需保持在线"
        >
          <span className="settings-inline-status">
            <span className={`status-dot ${daemonOnline ? "is-online" : "is-offline"}`} />
            {daemonOnline ? "在线" : "离线"}
          </span>
        </SettingRow>
      </SettingsRows>
    </SettingsGroup>
  );
}

export function SettingsMobileTab({
  desktop,
  daemon,
  accessOrigin,
  accessKindLabel,
  mobileGuidanceText,
}: {
  desktop?: DesktopInfo | null;
  daemon: DaemonStatus;
  accessOrigin: string;
  accessKindLabel: string;
  mobileGuidanceText: string;
}) {
  const [netInfo, setNetInfo] = useState<DesktopNetworkInfo | null>(null);
  const [qrInput, setQrInput] = useState(() => (accessOrigin.startsWith("https://") ? accessOrigin : ""));
  const [copied, setCopied] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [pairExpiresAt, setPairExpiresAt] = useState(0);
  const [pairRemainingSec, setPairRemainingSec] = useState(0);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState("");
  const [qrFormat, setQrFormat] = useState<QrPayloadFormat>("url");
  const [tunnel, setTunnel] = useState<DesktopTunnelStatus | null>(null);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [syncStatus, setSyncStatus] = useState("");
  const [syncError, setSyncError] = useState("");
  const [syncBusy, setSyncBusy] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const getNetwork = window.asterDesktop?.getNetworkInfo;
    if (!desktop || !getNetwork) return;
    void getNetwork()
      .then((info) => {
        setNetInfo(info);
        if (!qrInput && info.origin.startsWith("https://")) setQrInput(info.origin);
      })
      .catch(() => {});
  }, [desktop, qrInput]);

  useEffect(() => {
    const tunnelApi = window.asterDesktop?.tunnel;
    if (!desktop || desktop.mode !== "local" || !tunnelApi) return;
    void tunnelApi.status()
      .then((status) => {
        setTunnel(status);
        if (status.status === "running" && status.publicUrl && !qrInput) setQrInput(status.publicUrl);
      })
      .catch(() => {});
  }, [desktop, qrInput]);

  const handleToggleTunnel = async () => {
    const apiTunnel = window.asterDesktop?.tunnel;
    if (!apiTunnel) return;
    setTunnelBusy(true);
    try {
      const next = tunnel?.status === "running" ? await apiTunnel.stop() : await apiTunnel.start();
      setTunnel(next);
      if (next.status === "running" && next.publicUrl) setQrInput(next.publicUrl);
    } catch (error) {
      setTunnel({
        status: "error",
        provider: "cloudflared",
        available: tunnel?.available ?? false,
        error: readableError(error, "隧道操作失败"),
      });
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleExportSnapshot = async () => {
    setSyncBusy(true);
    setSyncError("");
    setSyncStatus("");
    try {
      const snapshot = await api.exportStateSnapshot();
      const blob = new Blob([`${JSON.stringify(snapshot, null, 2)}\n`], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `aster-state-snapshot-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setSyncStatus("已导出数据快照（不含任何密钥或登录凭据）。");
    } catch (error) {
      setSyncError(readableError(error, "导出失败"));
    } finally {
      setSyncBusy(false);
    }
  };

  const handleImportSnapshot = async (file: File) => {
    setSyncBusy(true);
    setSyncError("");
    setSyncStatus("");
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const m = (await api.importStateSnapshot(parsed)).merged;
      setSyncStatus(`已合并：会话 ${m.threads}、消息 ${m.messages}、目标 ${m.goals}、记忆 ${m.memories}、机器人 ${m.bots}。`);
    } catch (error) {
      setSyncError(readableError(error, "导入失败"));
    } finally {
      setSyncBusy(false);
      if (importRef.current) importRef.current.value = "";
    }
  };

  useEffect(() => {
    if (!pairExpiresAt) { setPairRemainingSec(0); return; }
    const update = () => {
      const left = Math.max(0, Math.ceil((pairExpiresAt - Date.now()) / 1000));
      setPairRemainingSec(left);
      if (left <= 0) {
        setPairCode("");
        setPairExpiresAt(0);
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [pairExpiresAt]);

  const handleGeneratePairCode = async () => {
    setPairBusy(true);
    setPairError("");
    try {
      const res = await api.createMobilePairCode("mobile-qr");
      setPairCode(res.code);
      setPairExpiresAt(res.expiresAt);
    } catch (error) {
      setPairError(readableError(error, "生成配对码失败"));
    } finally {
      setPairBusy(false);
    }
  };

  const extraUrls = useMemo(() => {
    const out: string[] = [];
    if (tunnel?.status === "running" && tunnel.publicUrl) out.push(tunnel.publicUrl);
    if (netInfo?.lanAddresses?.length) {
      let port = "";
      try { port = new URL(netInfo.origin).port; } catch { /* ignore */ }
      for (const ip of netInfo.lanAddresses) out.push(`http://${ip}${port ? `:${port}` : ""}`);
    }
    return out;
  }, [netInfo, tunnel]);

  const qrState = useMemo(
    () => buildQrSvgState(qrInput, pairRemainingSec > 0 ? pairCode : "", qrFormat, extraUrls),
    [qrInput, pairCode, pairRemainingSec, qrFormat, extraUrls],
  );
  const showTunnelRow = Boolean(desktop?.mode === "local" && window.asterDesktop?.tunnel);
  const pwa = usePwaInstall();

  return (
    <>
      <SettingsLead>{mobileGuidanceText}</SettingsLead>
      <SettingsGroup
        label="安装为手机版 App"
        anchor="mobile-pwa-install"
        footnote="PWA 全屏模式支持独立桌面图标、隐藏浏览器地址栏与刘海屏安全区，且自动跟随电脑端更新。如需独立 Android .apk 安装包，可使用仓库 mobile/ 目录下的 Capacitor 工程与 GitHub Actions 云打包。"
      >
        <SettingsRows>
          <SettingRow
            icon={Smartphone}
            tone={pwa.installed ? "green" : "blue"}
            title="全屏应用安装 (PWA)"
            subtitle={
              pwa.installed
                ? "当前正以独立手机 App 模式全屏运行"
                : pwa.canPrompt
                  ? "浏览器已就绪，点击右侧按钮即可一键安装到主屏幕"
                  : pwa.iosSafari
                    ? "在 Safari 点击底部「分享」图标 → 选择「添加到主屏幕」"
                    : "用手机 Chrome / Edge 打开下方二维码链接后，点菜单「添加到主屏幕 / 安装应用」"
            }
          >
            {pwa.installed ? (
              <span className="settings-pill is-accent">已安装</span>
            ) : pwa.canPrompt ? (
              <button
                type="button"
                className="settings-inline-button is-primary"
                onClick={() => void pwa.triggerInstall()}
              >
                <Download size={13} /> 一键安装
              </button>
            ) : (
              <span className="settings-pill">{pwa.iosSafari ? "Safari 分享安装" : "浏览器菜单安装"}</span>
            )}
          </SettingRow>
        </SettingsRows>
      </SettingsGroup>
      <SettingsGroup label="手机扫码连接" anchor="mobile-access">
        <SettingsRows>
          <SettingRow icon={Smartphone} tone="teal" title="当前页面地址" subtitle={accessKindLabel}>
            <code>{accessOrigin || "无法读取"}</code>
          </SettingRow>
          {showTunnelRow && (
            <CloudflareTunnelRow tunnel={tunnel} busy={tunnelBusy} onToggle={() => void handleToggleTunnel()} />
          )}
        </SettingsRows>

        <MobileQrCard
          qrInput={qrInput}
          qrState={qrState}
          copied={copied}
          netInfo={netInfo}
          pairBusy={pairBusy}
          pairRemainingSec={pairRemainingSec}
          pairError={pairError}
          qrFormat={qrFormat}
          onChangeFormat={setQrFormat}
          onGeneratePairCode={() => void handleGeneratePairCode()}
          onChangeInput={(value) => { setQrInput(value); setCopied(false); }}
          onCopy={() => {
            if (!qrState.ok) return;
            void navigator.clipboard?.writeText(qrState.payloadText).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            });
          }}
        />
      </SettingsGroup>

      <SnapshotBackupGroup
        daemonOnline={daemon.online}
        syncStatus={syncStatus}
        syncError={syncError}
        syncBusy={syncBusy}
        importRef={importRef}
        onExport={() => void handleExportSnapshot()}
        onImport={(file) => void handleImportSnapshot(file)}
      />
    </>
  );
}
