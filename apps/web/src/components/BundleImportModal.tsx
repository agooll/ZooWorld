import { AlertTriangle, Check, FileText, LoaderCircle, Sparkles, Upload, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  parseConfigBundleMarkdown,
  type ParsedConfigBundle,
} from "../../../../packages/protocol/src/index.ts";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { api, readableError } from "../shared/api";
import type { BotInfo, EngineInfo, RoomInfo, ThreadInfo } from "../shared/types";
import { BotFace } from "./BotFace";

function pickValidModel(candidate: string | undefined, engine: EngineInfo): string {
  if (candidate && engine.models.some((m) => m.id === candidate)) return candidate;
  return engine.defaultModel || engine.models[0]?.id || "";
}

function uniqueBotName(base: string, existingNames: Set<string>): string {
  const clean = base.trim().slice(0, 40) || "导入机器人";
  if (!existingNames.has(clean.toLowerCase())) return clean;
  for (let idx = 2; idx <= 99; idx += 1) {
    const next = `${clean.slice(0, 35)}-${idx}`;
    if (!existingNames.has(next.toLowerCase())) return next;
  }
  return `${clean.slice(0, 32)}-${Date.now().toString(36)}`;
}

async function importSingleBotSpec(options: {
  name: string;
  avatar?: string;
  roleDescription?: string;
  model?: string;
  instructions: string;
  permissionOverrides?: BotInfo["permissionOverrides"];
  applyPermissions: boolean;
  updateExisting: boolean;
  existingBots: BotInfo[];
  takenNames: Set<string>;
  engine: EngineInfo;
}): Promise<BotInfo> {
  const existing = options.existingBots.find((b) => b.name.trim().toLowerCase() === options.name.trim().toLowerCase());
  const model = pickValidModel(options.model, options.engine);
  const perms = options.applyPermissions && options.permissionOverrides ? options.permissionOverrides : undefined;
  if (options.updateExisting && existing) {
    const res = await api.updateBot(existing.id, {
      ...(options.avatar ? { avatar: options.avatar } : {}),
      ...(options.roleDescription !== undefined ? { roleDescription: options.roleDescription } : {}),
      instructions: options.instructions,
      ...(model ? { model } : {}),
      ...(perms ? { permissionOverrides: perms } : {}),
    });
    return res.bot;
  }
  const finalName = uniqueBotName(options.name, options.takenNames);
  options.takenNames.add(finalName.toLowerCase());
  const res = await api.createBot({
    name: finalName,
    ...(options.avatar ? { avatar: options.avatar } : {}),
    ...(options.roleDescription ? { roleDescription: options.roleDescription } : {}),
    instructions: options.instructions,
    ...(model ? { model } : {}),
  });
  if (perms) {
    const patched = await api.updateBot(res.bot.id, { permissionOverrides: perms });
    return patched.bot;
  }
  return res.bot;
}

function BundlePreviewCard({
  parsed,
  importedMcpNames,
}: {
  parsed: ParsedConfigBundle;
  importedMcpNames: Set<string>;
}) {
  const mcps = parsed.kind === "bot" ? parsed.bot.requiredMcps : parsed.team.requiredMcps;
  const perms = parsed.kind === "bot" ? parsed.bot.recommendedPermissions : parsed.team.recommendedPermissions;
  return (
    <div className="bundle-preview-card">
      <div className="bundle-preview-head">
        <span className="persona-step-pill is-active">
          {parsed.kind === "bot" ? "单机器人配置包" : `协作团队配置包 · ${parsed.team.members.length} 位成员`}
        </span>
        <strong>{parsed.kind === "bot" ? parsed.bot.name : parsed.team.title}</strong>
      </div>
      {parsed.kind === "bot" ? (
        <p className="bundle-preview-sub">{parsed.bot.roleDescription || "未设置职责摘要"}</p>
      ) : (
        <ul className="bundle-member-list">
          {parsed.team.members.map((m) => (
            <li key={m.name}>
              <span className="bundle-member-name">
                <span className="bundle-member-avatar" aria-hidden="true"><BotFace avatar={m.avatar} mood="rest" /></span>
                <strong>{m.name}</strong>
              </span>
              <small>{m.role === "coordinator" ? "统筹" : "成员"}{m.muted ? " · 默认静音" : ""}{m.toolAccess === "readonly" ? " · 只读" : ""}</small>
            </li>
          ))}
        </ul>
      )}
      {mcps.length > 0 && (
        <div className="bundle-meta-block">
          <span>所需 MCP 服务清单：</span>
          <div className="bundle-mcp-chips">
            {mcps.map((name) => {
              const ready = importedMcpNames.has(name.toLowerCase());
              return (
                <span key={name} className={`bundle-mcp-chip ${ready ? "is-ready" : "is-missing"}`}>
                  {ready ? <Check size={11} /> : <AlertTriangle size={11} />}
                  <code>{name}</code>
                  <small>{ready ? "已接入" : "未导入"}</small>
                </span>
              );
            })}
          </div>
        </div>
      )}
      {perms && Object.keys(perms).length > 0 && (
        <div className="bundle-meta-block">
          <span>建议权限配置：<code>{Object.entries(perms).map(([k, v]) => `${k}=${v}`).join(", ")}</code></span>
        </div>
      )}
    </div>
  );
}

export function BundleImportModal({
  initialMarkdown = "",
  bots,
  engine,
  onBotSaved,
  onRoomCreated,
  onClose,
  notify,
}: {
  initialMarkdown?: string;
  bots: BotInfo[];
  engine: EngineInfo;
  onBotSaved: (bot: BotInfo) => void;
  onRoomCreated?: (room: RoomInfo, thread?: ThreadInfo) => void;
  onClose: () => void;
  notify?: (message: string) => void;
}) {
  const [rawMd, setRawMd] = useState(initialMarkdown);
  const [updateExisting, setUpdateExisting] = useState(true);
  const [applyPermissions, setApplyPermissions] = useState(true);
  const [importedMcpNames, setImportedMcpNames] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useOverlayLayer({
    active: true,
    priority: 45,
    containerRef: dialogRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    onEscape: () => { if (!busy) onClose(); },
  });

  useEffect(() => {
    void api.ecosystem()
      .then((res) => {
        const names = (res.imported?.mcpServers ?? []).map((s) => s.name.trim().toLowerCase()).filter(Boolean);
        setImportedMcpNames(new Set(names));
      })
      .catch(() => {});
  }, []);

  const parsedResult = useMemo<{ ok: true; data: ParsedConfigBundle } | { ok: false; error: string } | null>(() => {
    if (!rawMd.trim()) return null;
    try {
      return { ok: true, data: parseConfigBundleMarkdown(rawMd) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "解析配置包失败" };
    }
  }, [rawMd]);

  const readFileText = async (file: File) => {
    const text = await file.text();
    setRawMd(text);
    setSubmitError("");
  };

  const executeImport = async () => {
    if (!parsedResult || !parsedResult.ok || busy) return;
    setBusy(true);
    setSubmitError("");
    try {
      const takenNames = new Set(bots.map((b) => b.name.trim().toLowerCase()));
      const bundle = parsedResult.data;
      if (bundle.kind === "bot") {
        const saved = await importSingleBotSpec({
          ...bundle.bot,
          applyPermissions,
          updateExisting,
          existingBots: bots,
          takenNames,
          engine,
        });
        onBotSaved(saved);
        notify?.(`已导入机器人「${saved.name}」`);
        onClose();
        return;
      }

      const createdOrUpdated: Array<{ spec: (typeof bundle.team.members)[number]; bot: BotInfo }> = [];
      for (const spec of bundle.team.members) {
        const bot = await importSingleBotSpec({
          name: spec.name,
          avatar: spec.avatar,
          roleDescription: spec.roleDescription,
          model: spec.model,
          instructions: spec.instructions,
          applyPermissions: false,
          updateExisting,
          existingBots: bots,
          takenNames,
          engine,
        });
        onBotSaved(bot);
        createdOrUpdated.push({ spec, bot });
      }
      const coord = createdOrUpdated.find((item) => item.spec.name === bundle.team.coordinatorName)
        ?? createdOrUpdated.find((item) => item.spec.role === "coordinator")
        ?? createdOrUpdated[0]!;
      const created = await api.createRoom({
        title: bundle.team.title,
        coordinatorBotId: coord.bot.id,
        memberIds: createdOrUpdated.map((item) => item.bot.id),
      });
      let finalRoom = created.room;
      const patchRes = await api.updateRoomSettings(finalRoom.id, {
        expectedVersion: finalRoom.version,
        routingMode: bundle.team.routingMode,
        ...(bundle.team.announcement ? { announcement: bundle.team.announcement } : {}),
        ...(applyPermissions && bundle.team.recommendedPermissions ? { permissionOverrides: bundle.team.recommendedPermissions } : {}),
      });
      finalRoom = patchRes.room;
      for (const { spec, bot } of createdOrUpdated) {
        if (spec.toolAccess === "readonly") {
          const r = await api.updateRoomSettings(finalRoom.id, { expectedVersion: finalRoom.version, memberAccess: { botId: bot.id, mode: "readonly" } });
          finalRoom = r.room;
        }
        if (spec.muted) {
          const r = await api.updateRoomSettings(finalRoom.id, { expectedVersion: finalRoom.version, memberMuted: { botId: bot.id, muted: true } });
          finalRoom = r.room;
        }
      }
      onRoomCreated?.(finalRoom, created.thread);
      notify?.(`已导入团队「${finalRoom.title}」（含 ${createdOrUpdated.length} 位成员）`);
      onClose();
    } catch (err) {
      setSubmitError(readableError(err, "导入配置包失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onClick={() => { if (!busy) onClose(); }}>
      <div
        ref={dialogRef}
        className="modal-card persona-setup-modal bundle-import-modal"
        role="dialog"
        aria-modal="true"
        aria-label="导入 .md 配置包"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="persona-setup-head">
          <div>
            <h2><FileText size={17} /> 导入 .md 配置包</h2>
            <p>支持拖入或粘贴单机器人（aster-bot）与团队编排（aster-team）.md 文件</p>
          </div>
          <button type="button" ref={closeRef} className="icon-button" onClick={onClose} disabled={busy} aria-label="关闭导入">
            <X size={18} />
          </button>
        </header>

        <div className="persona-setup-body">
          <div
            className="bundle-dropzone"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const file = e.dataTransfer?.files?.[0];
              if (file) void readFileText(file);
            }}
          >
            <Upload size={16} />
            <span>将 .md 文件拖入此处，或点击选择文件</span>
            <button type="button" className="settings-inline-button" onClick={() => fileRef.current?.click()} disabled={busy}>
              选择 .md 文件
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".md,.markdown,text/markdown,text/plain"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void readFileText(file);
                e.target.value = "";
              }}
            />
          </div>

          <label className="persona-field">
            <span>配置包文本（可直接粘贴或微调）</span>
            <textarea
              rows={6}
              value={rawMd}
              onChange={(e) => setRawMd(e.target.value)}
              placeholder={"---\nkind: aster-bot\nname: 代码审计助手\n---\n\n## System Prompt\n..."}
              disabled={busy}
            />
          </label>

          {parsedResult && !parsedResult.ok && <div className="bot-error" role="alert">{parsedResult.error}</div>}
          {parsedResult?.ok && <BundlePreviewCard parsed={parsedResult.data} importedMcpNames={importedMcpNames} />}

          <div className="bundle-options">
            <label className="settings-check-row">
              <input type="checkbox" checked={updateExisting} onChange={(e) => setUpdateExisting(e.target.checked)} disabled={busy} />
              <span>若存在同名机器人则覆盖更新（取消则自动新建副本）</span>
            </label>
            <label className="settings-check-row">
              <input type="checkbox" checked={applyPermissions} onChange={(e) => setApplyPermissions(e.target.checked)} disabled={busy} />
              <span>同时应用配置包里的推荐权限策略</span>
            </label>
          </div>
          {submitError && <div className="bot-error" role="alert">{submitError}</div>}
        </div>

        <footer className="persona-setup-foot">
          <button type="button" className="bot-secondary-button" onClick={onClose} disabled={busy}>取消</button>
          <button
            type="button"
            className="bot-primary-button"
            disabled={busy || !parsedResult?.ok}
            onClick={() => void executeImport()}
          >
            {busy ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
            确认导入配置包
          </button>
        </footer>
      </div>
    </div>
  );
}
