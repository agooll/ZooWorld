import { Check, CircleAlert, Mail, MessageSquare, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { api, readableError } from "../../shared/api";
import { confirmAction } from "../../shared/confirmDialog";
import type { BotInfo, ChannelBridgeInfo, ChannelKind, RoomInfo, ThreadInfo } from "../../shared/types";
import { ChannelBridgeCard } from "./ChannelBridgeCard";
import {
  buildEmailConfigPayload,
  buildSecretsPatch,
  ChannelEditorForm,
  emptyChannelForm,
  formFromChannel,
  parseSendersInput,
  type ChannelFormState,
} from "./ChannelEditorForm";

export function SettingsChannelsTab({
  origin,
  onBusyChange,
}: {
  origin: string;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [channels, setChannels] = useState<ChannelBridgeInfo[]>([]);
  const [threads, setThreads] = useState<ThreadInfo[]>([]);
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [bots, setBots] = useState<BotInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<ChannelFormState | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [copiedId, setCopiedId] = useState("");

  const setSaving = useCallback((next: boolean) => {
    setBusy(next);
    onBusyChange?.(next);
  }, [onBusyChange]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [channelsRes, bootstrapRes] = await Promise.all([api.channels(), api.bootstrap()]);
      setChannels(channelsRes.channels);
      setThreads((bootstrapRes.threads ?? []).filter((t) => !t.archivedAt && t.kind === "direct"));
      setRooms((bootstrapRes.rooms ?? []).filter((r) => !r.archivedAt));
      setBots(bootstrapRes.bots ?? []);
    } catch (err) {
      setError(readableError(err, "加载外部消息通道失败。"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const defaultThreadId = useMemo(() => threads[0]?.id ?? "", [threads]);
  const defaultRoomId = useMemo(() => rooms[0]?.id ?? "", [rooms]);

  const openCreateForm = (kind: ChannelKind) => {
    setError("");
    setNotice("");
    setForm(emptyChannelForm(kind, defaultThreadId, defaultRoomId));
  };

  const saveForm = async (current: ChannelFormState) => {
    const secrets = buildSecretsPatch(current);
    const allowedSenders = parseSendersInput(current.allowedSendersText);
    const emailConfig = current.kind === "email" ? buildEmailConfigPayload(current) : undefined;
    if (current.editingId) {
      const res = await api.updateChannel(current.editingId, {
        name: current.name.trim(),
        enabled: current.enabled,
        targetKind: current.targetKind,
        targetId: current.targetId,
        allowedSenders,
        botUsername: current.kind === "telegram" ? (current.botUsername.trim() || null) : null,
        appId: ["feishu", "dingtalk", "wecom"].includes(current.kind) ? (current.appId.trim() || null) : null,
        wecomAgentId: current.kind === "wecom" ? (current.wecomAgentId.trim() || null) : null,
        ...(emailConfig ? { emailConfig } : {}),
        ...(secrets ? { secrets } : {}),
      });
      setChannels((prev) => prev.map((c) => (c.id === res.channel.id ? res.channel : c)));
      setNotice(`已更新通道「${res.channel.name}」。`);
      return;
    }
    const res = await api.createChannel({
      kind: current.kind,
      name: current.name.trim(),
      enabled: current.enabled,
      targetKind: current.targetKind,
      targetId: current.targetId,
      allowedSenders,
      ...(current.kind === "telegram" && current.botUsername.trim() ? { botUsername: current.botUsername.trim() } : {}),
      ...(["feishu", "dingtalk", "wecom"].includes(current.kind) && current.appId.trim() ? { appId: current.appId.trim() } : {}),
      ...(current.kind === "wecom" && current.wecomAgentId.trim() ? { wecomAgentId: current.wecomAgentId.trim() } : {}),
      ...(emailConfig ? { emailConfig } : {}),
      ...(secrets ? { secrets } : {}),
    });
    setChannels((prev) => [res.channel, ...prev]);
    setNotice(`已创建通道「${res.channel.name}」。`);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!form) return;
    if (!form.name.trim()) { setError("请填写通道名称。"); return; }
    if (!form.targetId.trim()) { setError("请选择消息接入的目标会话或群聊。"); return; }
    if (form.kind === "email" && !form.emailAddress.trim()) { setError("请填写邮箱地址。"); return; }
    setError("");
    setNotice("");
    setSaving(true);
    try {
      await saveForm(form);
      setForm(null);
    } catch (err) {
      setError(readableError(err, "保存通道配置失败。"));
    } finally {
      setSaving(false);
    }
  };

  const runChannelAction = async (fn: () => Promise<void>, fallbackErr: string) => {
    setError("");
    setNotice("");
    setSaving(true);
    try {
      await fn();
    } catch (err) {
      setError(readableError(err, fallbackErr));
    } finally {
      setSaving(false);
    }
  };

  const copyWebhookUrl = async (channel: ChannelBridgeInfo) => {
    const fullUrl = `${origin || window.location.origin}${channel.webhookPath}`;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopiedId(channel.id);
      setTimeout(() => setCopiedId((cur) => (cur === channel.id ? "" : cur)), 1800);
    } catch {
      setError(`请手动复制回调地址：${fullUrl}`);
    }
  };

  return (
    <section className="settings-card" id="im-channels">
      <div className="settings-card-head">
        <h3>外部消息与邮箱通道</h3>
        <div className="channel-header-actions">
          <button type="button" className="settings-inline-button is-primary" disabled={busy || loading} onClick={() => openCreateForm("email")}>
            <Mail size={14} />
            <span>新增邮箱（QQ / 163）</span>
          </button>
          <button type="button" className="settings-inline-button" disabled={busy || loading} onClick={() => openCreateForm("feishu")}>
            <Plus size={14} />
            <span>飞书</span>
          </button>
          <button type="button" className="settings-inline-button" disabled={busy || loading} onClick={() => openCreateForm("dingtalk")}>
            <Plus size={14} />
            <span>钉钉</span>
          </button>
          <button type="button" className="settings-inline-button" disabled={busy || loading} onClick={() => openCreateForm("wecom")}>
            <Plus size={14} />
            <span>企业微信</span>
          </button>
          <button type="button" className="settings-inline-button" disabled={busy || loading} onClick={() => openCreateForm("telegram")}>
            <Plus size={14} />
            <span>Telegram</span>
          </button>
        </div>
      </div>
      <p className="settings-muted">
        支持本机直接连接 QQ / 163 / 企业邮收发邮件，也支持接入飞书、钉钉、企业微信与 Telegram。所有授权码与密钥均隔离存储在服务端，不在页面回显。
      </p>

      {error && <p className="settings-error settings-feedback-banner" role="alert"><CircleAlert size={15} /><span>{error}</span></p>}
      {notice && <p className="settings-success settings-feedback-banner" role="status"><Check size={15} /><span>{notice}</span></p>}

      {form && (
        <ChannelEditorForm
          form={form}
          busy={busy}
          threads={threads}
          rooms={rooms}
          bots={bots}
          defaultThreadId={defaultThreadId}
          defaultRoomId={defaultRoomId}
          setForm={setForm}
          onSubmit={(e) => void handleSubmit(e)}
        />
      )}

      {loading ? (
        <p className="settings-muted">正在加载通道列表…</p>
      ) : channels.length === 0 ? (
        <div className="channel-empty-state">
          <MessageSquare size={18} />
          <div>
            <strong>尚未配置外部消息或邮箱通道</strong>
            <p className="settings-muted">点击右上角按钮即可绑定 QQ 邮箱、钉钉、企业微信、飞书或 Telegram。</p>
          </div>
        </div>
      ) : (
        <div className="channel-bridge-list">
          {channels.map((channel) => (
            <ChannelBridgeCard
              key={channel.id}
              channel={channel}
              origin={origin}
              busy={busy}
              copiedId={copiedId}
              onCopy={(c) => void copyWebhookUrl(c)}
              onTest={(c, mode) => void runChannelAction(async () => {
                const res = await api.testChannelBridge(c.id, { mode });
                setNotice(`${c.name}：${res.message}`);
              }, "通道测试失败。")}
              onEdit={(c) => setForm(formFromChannel(c))}
              onToggle={(c) => void runChannelAction(async () => {
                const res = await api.updateChannel(c.id, { enabled: !c.enabled });
                setChannels((prev) => prev.map((item) => (item.id === res.channel.id ? res.channel : item)));
                setNotice(`已${res.channel.enabled ? "启用" : "停用"}通道「${res.channel.name}」。`);
              }, "更新通道状态失败。")}
              onDelete={(c) => void (async () => {
                const ok = await confirmAction({
                  title: "删除外部通道",
                  message: `确定删除通道「${c.name}」？`,
                  detail: "删除后将停止接收与回复来自该外部通道或邮箱的消息，已保存的密钥会同步清除。",
                  confirmLabel: "删除通道",
                  tone: "danger",
                });
                if (!ok) return;
                await runChannelAction(async () => {
                  await api.deleteChannel(c.id);
                  setChannels((prev) => prev.filter((item) => item.id !== c.id));
                  if (form?.editingId === c.id) setForm(null);
                  setNotice(`已删除通道「${c.name}」。`);
                }, "删除通道失败。");
              })()}
            />
          ))}
        </div>
      )}
    </section>
  );
}
