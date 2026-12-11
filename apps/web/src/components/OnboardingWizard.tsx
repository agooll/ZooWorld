import { CheckCircle2, Cpu, FolderGit2, FolderOpen, LoaderCircle, RefreshCw, Sparkles, Wifi, WifiOff, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import type { DaemonStatus, EngineInfo } from "../shared/types";

export const ONBOARDING_DONE_KEY = "aster.onboarding.done";

export function isOnboardingDone(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(ONBOARDING_DONE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markOnboardingDone(): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(ONBOARDING_DONE_KEY, "1");
  } catch {
    /* 隐私模式忽略 */
  }
}

interface OnboardingWizardProps {
  desktop?: DesktopInfo | null;
  daemon: DaemonStatus;
  engine: EngineInfo;
  onOpenProviders: () => void;
  onRefreshBootstrap: () => void;
  onClose: () => void;
}

function OnboardingProxyBox({
  httpProxyDraft,
  httpsProxyDraft,
  noProxyDraft,
  proxySaving,
  proxyFeedback,
  onChangeHttp,
  onChangeHttps,
  onChangeNoProxy,
  onSave,
}: {
  httpProxyDraft: string;
  httpsProxyDraft: string;
  noProxyDraft: string;
  proxySaving: boolean;
  proxyFeedback: { ok: boolean; text: string } | null;
  onChangeHttp: (value: string) => void;
  onChangeHttps: (value: string) => void;
  onChangeNoProxy: (value: string) => void;
  onSave: () => void;
}) {
  return (
    <div className="onboarding-proxy-box">
      <div className="onboarding-proxy-grid">
        <label>
          HTTP_PROXY
          <input type="url" value={httpProxyDraft} onChange={(event) => onChangeHttp(event.target.value)} placeholder="http://127.0.0.1:7890" />
        </label>
        <label>
          HTTPS_PROXY
          <input type="url" value={httpsProxyDraft} onChange={(event) => onChangeHttps(event.target.value)} placeholder="http://127.0.0.1:7890" />
        </label>
        <label>
          NO_PROXY
          <input type="text" value={noProxyDraft} onChange={(event) => onChangeNoProxy(event.target.value)} placeholder="localhost,127.0.0.1" />
        </label>
      </div>
      <div className="onboarding-inline-actions">
        <button type="button" disabled={proxySaving} onClick={onSave}>
          {proxySaving ? "保存中…" : "保存代理设置"}
        </button>
        {window.asterDesktop?.restart && (
          <button type="button" onClick={() => void window.asterDesktop?.restart?.()}>
            立即重启服务生效
          </button>
        )}
      </div>
      {proxyFeedback && (
        <p className={`onboarding-proxy-feedback ${proxyFeedback.ok ? "is-ok" : "is-err"}`}>
          {proxyFeedback.text}
        </p>
      )}
    </div>
  );
}

function OnboardingCheckStep({
  daemon,
  engine,
  preflight,
  checking,
  proxyOpen,
  proxyBox,
  onRunCheck,
  onToggleProxy,
}: {
  daemon: DaemonStatus;
  engine: EngineInfo;
  preflight: DesktopPreflightInfo | null;
  checking: boolean;
  proxyOpen: boolean;
  proxyBox: React.ReactNode;
  onRunCheck: () => void;
  onToggleProxy: () => void;
}) {
  const openCodeStatus = preflight
    ? (preflight.opencodeAvailable ? `已就绪 (${preflight.opencodeVersion || "CLI"})` : "未检测到")
    : (engine.available ? "可用" : "未就绪");
  const openCodeReady = engine.available || preflight?.opencodeAvailable;

  return (
    <div className="onboarding-step">
      <h3>检查运行环境与网络</h3>
      <p className="onboarding-desc">
        即使未安装本地 CLI 助手，也可以在第 3 步填入 API 密钥直接使用。
      </p>
      <ul className="onboarding-checks">
        <li>
          {daemon.online ? <Wifi size={16} className="is-good" /> : <WifiOff size={16} className="is-warn" />}
          <div>
            <strong>本地服务：{daemon.online ? "在线" : "离线"}</strong>
            <span>{daemon.deviceId || "本地或远端设备"}</span>
          </div>
        </li>
        <li>
          <Cpu size={16} className={openCodeReady ? "is-good" : "is-warn"} />
          <div>
            <strong>OpenCode：{openCodeStatus}</strong>
            <span>
              {preflight && !preflight.opencodeAvailable
                ? "可先跳过，直接用自己的 API 密钥。"
                : "可在聊天窗口顶部随时切换模型。"}
            </span>
          </div>
        </li>
        {preflight && (
          <>
            <li>
              <FolderGit2 size={16} className={preflight.gitAvailable ? "is-good" : "is-warn"} />
              <div>
                <strong>Git：{preflight.gitAvailable ? `已就绪 (${preflight.gitVersion || "git"})` : "未检测到"}</strong>
                <span>
                  {preflight.gitAvailable ? "支持代码变更对比与一键撤销。" : "安装 Git 后可查看修改对比与撤销文件更改。"}
                </span>
              </div>
            </li>
            <li>
              <CheckCircle2 size={16} className={preflight.proxyConfigured ? "is-good" : ""} />
              <div>
                <strong>网络代理：{preflight.proxyConfigured ? "已启用" : "直连"}</strong>
                <span>可按需在下方设置 HTTP / HTTPS 代理。</span>
              </div>
            </li>
          </>
        )}
      </ul>
      <div className="onboarding-inline-actions">
        <button type="button" onClick={onRunCheck} disabled={checking}>
          {checking ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />} 重新检测
        </button>
        {window.asterDesktop?.preferences && (
          <button type="button" aria-expanded={proxyOpen} onClick={onToggleProxy}>
            {proxyOpen ? "收起代理设置" : "配置网络代理…"}
          </button>
        )}
      </div>
      {window.asterDesktop?.preferences && proxyOpen && proxyBox}
    </div>
  );
}

export function OnboardingWizard({
  desktop,
  daemon,
  engine,
  onOpenProviders,
  onRefreshBootstrap,
  onClose,
}: OnboardingWizardProps) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [preflight, setPreflight] = useState<DesktopPreflightInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [httpProxyDraft, setHttpProxyDraft] = useState("");
  const [httpsProxyDraft, setHttpsProxyDraft] = useState("");
  const [noProxyDraft, setNoProxyDraft] = useState("");
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyOpen, setProxyOpen] = useState(false);
  const [proxyFeedback, setProxyFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const refreshBootstrapRef = useRef(onRefreshBootstrap);
  refreshBootstrapRef.current = onRefreshBootstrap;

  const runCheck = useCallback(async (refreshBootstrap = false) => {
    setChecking(true);
    try {
      if (refreshBootstrap) refreshBootstrapRef.current();
      if (window.asterDesktop?.preflight) {
        const info = await window.asterDesktop.preflight();
        setPreflight(info);
        setHttpProxyDraft(info.httpProxy ?? "");
        setHttpsProxyDraft(info.httpsProxy ?? "");
        setNoProxyDraft(info.noProxy ?? "");
      }
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void runCheck(false);
  }, [runCheck]);

  const finish = useCallback(() => {
    markOnboardingDone();
    onClose();
  }, [onClose]);

  useOverlayLayer({
    active: true,
    priority: 35,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: [".sidebar-tool[aria-label=\"设置\"]", ".mobile-menu-button"],
    onEscape: finish,
  });

  const handleSaveProxy = () => {
    setProxySaving(true);
    setProxyFeedback(null);
    void window.asterDesktop?.preferences?.set({
      httpProxy: httpProxyDraft.trim(),
      httpsProxy: httpsProxyDraft.trim(),
      noProxy: noProxyDraft.trim(),
    })
      .then(async () => {
        setProxyFeedback({ ok: true, text: "代理设置已保存，重启本地服务后立即生效。" });
        await runCheck(false);
      })
      .catch((err) => {
        setProxyFeedback({ ok: false, text: err instanceof Error ? err.message : "代理格式无效" });
      })
      .finally(() => setProxySaving(false));
  };

  const executableModels = engine.models.filter((model) => model.executable !== false);
  const currentWorkspace = preflight?.workspace || desktop?.workspace || daemon.cwd || "默认工作区";
  const canChooseWorkspace = Boolean(desktop?.mode === "local" && window.asterDesktop?.chooseWorkspace);

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) finish();
      }}
    >
      <section ref={panelRef} className="onboarding-panel" role="dialog" aria-modal="true" aria-label="Zoo World 快速上手向导">
        <header className="onboarding-header">
          <div>
            <span className="approval-eyebrow">快速设置 · 第 {step} / 3 步</span>
            <h2><Sparkles size={18} /> 欢迎使用 Zoo World</h2>
          </div>
          <button ref={closeRef} type="button" className="icon-button" onClick={finish} aria-label="关闭向导">
            <X size={18} />
          </button>
        </header>

        <nav className="onboarding-step-nav" aria-label="引导步骤">
          <button type="button" className={step === 1 ? "is-active" : ""} onClick={() => setStep(1)}>1. 环境检查</button>
          <button type="button" className={step === 2 ? "is-active" : ""} onClick={() => setStep(2)}>2. 工作目录</button>
          <button type="button" className={step === 3 ? "is-active" : ""} onClick={() => setStep(3)}>3. 模型与密钥</button>
        </nav>

        <div className="onboarding-body">
          {step === 1 && (
            <OnboardingCheckStep
              daemon={daemon}
              engine={engine}
              preflight={preflight}
              checking={checking}
              proxyOpen={proxyOpen}
              onRunCheck={() => void runCheck(true)}
              onToggleProxy={() => setProxyOpen((open) => !open)}
              proxyBox={(
                <OnboardingProxyBox
                  httpProxyDraft={httpProxyDraft}
                  httpsProxyDraft={httpsProxyDraft}
                  noProxyDraft={noProxyDraft}
                  proxySaving={proxySaving}
                  proxyFeedback={proxyFeedback}
                  onChangeHttp={setHttpProxyDraft}
                  onChangeHttps={setHttpsProxyDraft}
                  onChangeNoProxy={setNoProxyDraft}
                  onSave={handleSaveProxy}
                />
              )}
            />
          )}

          {step === 2 && (
            <div className="onboarding-step">
              <h3>默认工作目录</h3>
              <p className="onboarding-desc">
                这里指定默认的工作目录；之后也可以在任意聊天顶部单独切换该对话的文件夹。
              </p>
              <div className="onboarding-box">
                <FolderOpen size={16} />
                <div>
                  <strong>当前主工作区</strong>
                  <code>{currentWorkspace}</code>
                </div>
              </div>
              {canChooseWorkspace && (
                <div className="onboarding-inline-actions">
                  <button type="button" onClick={() => void window.asterDesktop?.chooseWorkspace?.()}>
                    更改默认工作目录…
                  </button>
                </div>
              )}
            </div>
          )}

          {step === 3 && (
            <div className="onboarding-step">
              <h3>设置 AI 模型与密钥</h3>
              <p className="onboarding-desc">
                当前共有 <strong>{executableModels.length}</strong> 个立即可用模型（默认：<code>{engine.preferredDefaultModel ?? engine.defaultModel}</code>）。
              </p>
              <div className="onboarding-inline-actions">
                <button
                  type="button"
                  onClick={() => {
                    markOnboardingDone();
                    onClose();
                    onOpenProviders();
                  }}
                >
                  打开 AI 提供方配置密钥 / 模型…
                </button>
              </div>
            </div>
          )}
        </div>

        <footer className="onboarding-footer">
          <button type="button" onClick={finish}>跳过引导</button>
          <div className="onboarding-footer-right">
            {step > 1 && (
              <button type="button" onClick={() => setStep(step === 3 ? 2 : 1)}>上一步</button>
            )}
            {step < 3 ? (
              <button type="button" className="onboarding-primary" onClick={() => setStep(step === 1 ? 2 : 3)}>
                下一步
              </button>
            ) : (
              <button type="button" className="onboarding-primary" onClick={finish}>
                完成并开始使用
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
}
