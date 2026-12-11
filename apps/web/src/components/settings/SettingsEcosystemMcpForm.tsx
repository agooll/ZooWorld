import { useState, type FormEvent } from "react";
import type { DiscoveredMcpServer } from "../../shared/types";

export interface ManualMcpFormState {
  editingId?: string;
  name: string;
  transport: "stdio" | "http";
  command: string;
  argsText: string;
  url: string;
  envKeysText: string;
}

const MCP_TEMPLATES: Array<{
  id: string;
  label: string;
  values: Omit<ManualMcpFormState, "editingId">;
}> = [
  {
    id: "douyin",
    label: "抖音 CLI MCP (douyin)",
    values: {
      name: "douyin",
      transport: "stdio",
      command: "douyin",
      argsText: "mcp",
      url: "",
      envKeysText: "",
    },
  },
  {
    id: "qq-email",
    label: "QQ 邮箱 MCP (npx)",
    values: {
      name: "qq-email",
      transport: "stdio",
      command: "npx",
      argsText: "-y\nqq-email-mcp",
      url: "",
      envKeysText: "",
    },
  },
  {
    id: "fetch-http",
    label: "自定义 HTTP MCP",
    values: {
      name: "custom-http",
      transport: "http",
      command: "",
      argsText: "",
      url: "http://127.0.0.1:8080/mcp",
      envKeysText: "",
    },
  },
];

export function emptyManualMcpForm(): ManualMcpFormState {
  return {
    name: "",
    transport: "stdio",
    command: "",
    argsText: "",
    url: "",
    envKeysText: "",
  };
}

export function manualMcpFormFromServer(server: DiscoveredMcpServer): ManualMcpFormState {
  return {
    editingId: server.id,
    name: server.name,
    transport: server.transport,
    command: server.command ?? "",
    argsText: (server.args ?? []).join("\n"),
    url: server.url ?? "",
    envKeysText: server.envKeys.join(", "),
  };
}

function parseArgsLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseEnvKeysList(raw: string): string[] {
  return raw
    .split(/[\r\n,，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function SettingsEcosystemMcpForm({
  initial,
  busy,
  onCancel,
  onSave,
}: {
  initial: ManualMcpFormState;
  busy: boolean;
  onCancel: () => void;
  onSave: (server: DiscoveredMcpServer) => Promise<void>;
}) {
  const [form, setForm] = useState<ManualMcpFormState>(initial);
  const [localError, setLocalError] = useState("");

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    setLocalError("");
    const name = form.name.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      setLocalError("服务标识仅允许字母、数字、短横线或下划线（1-64 位），例如 douyin 或 qq-email。");
      return;
    }
    const envKeys = parseEnvKeysList(form.envKeysText);
    if (form.transport === "stdio") {
      const command = form.command.trim();
      if (!command) {
        setLocalError("请填写本地启动命令，例如 npx、douyin 或 python。");
        return;
      }
      const args = parseArgsLines(form.argsText);
      void onSave({
        id: form.editingId || `manual:${name}`,
        source: "manual",
        name,
        transport: "stdio",
        command,
        ...(args.length > 0 ? { args } : {}),
        envKeys,
        configPath: "Zoo World 设置",
      }).catch((err) => setLocalError(err instanceof Error ? err.message : "保存失败"));
      return;
    }

    const rawUrl = form.url.trim();
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        setLocalError("HTTP MCP 地址必须以 http:// 或 https:// 开头。");
        return;
      }
    } catch {
      setLocalError("请填写合法的 HTTP(S) 服务地址。");
      return;
    }
    void onSave({
      id: form.editingId || `manual:${name}`,
      source: "manual",
      name,
      transport: "http",
      url: rawUrl,
      envKeys,
      configPath: "Zoo World 设置",
    }).catch((err) => setLocalError(err instanceof Error ? err.message : "保存失败"));
  };

  return (
    <form className="api-profile-form ecosystem-manual-form" onSubmit={handleSubmit}>
      <div className="settings-card-head">
        <strong>{form.editingId ? `编辑 MCP：${form.name}` : "手动新增 MCP 服务"}</strong>
        {!form.editingId && (
          <div className="ecosystem-template-chips">
            {MCP_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="settings-inline-button"
                disabled={busy}
                onClick={() => {
                  setLocalError("");
                  setForm({ ...tpl.values });
                }}
              >
                {tpl.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {localError && <p className="settings-error settings-feedback-banner" role="alert">{localError}</p>}

      <div className="api-profile-form-grid">
        <label>
          <span>MCP 名称（工具前缀）</span>
          <input
            value={form.name}
            disabled={busy}
            placeholder="例如：douyin / qq-email"
            onChange={(e) => setForm((cur) => ({ ...cur, name: e.target.value }))}
          />
        </label>

        <label>
          <span>传输方式</span>
          <select
            value={form.transport}
            disabled={busy}
            onChange={(e) => setForm((cur) => ({ ...cur, transport: e.target.value === "http" ? "http" : "stdio" }))}
          >
            <option value="stdio">本机命令（stdio）</option>
            <option value="http">远程端点（http / sse）</option>
          </select>
        </label>

        {form.transport === "stdio" ? (
          <>
            <label>
              <span>启动命令</span>
              <input
                value={form.command}
                disabled={busy}
                placeholder="例如：npx、douyin、uvx"
                onChange={(e) => setForm((cur) => ({ ...cur, command: e.target.value }))}
              />
            </label>
            <label>
              <span>命令参数（每行一个）</span>
              <textarea
                rows={3}
                value={form.argsText}
                disabled={busy}
                placeholder={"例如：\n-y\nqq-email-mcp"}
                onChange={(e) => setForm((cur) => ({ ...cur, argsText: e.target.value }))}
              />
            </label>
          </>
        ) : (
          <label>
            <span>MCP 服务地址</span>
            <input
              value={form.url}
              disabled={busy}
              placeholder="https://example.com/mcp"
              onChange={(e) => setForm((cur) => ({ ...cur, url: e.target.value }))}
            />
          </label>
        )}

        <label>
          <span>透传宿主环境变量名（选填，逗号分隔键名，不填密钥值）</span>
          <input
            value={form.envKeysText}
            disabled={busy}
            placeholder="例如：QQ_MAIL_USER, QQ_MAIL_PASS"
            onChange={(e) => setForm((cur) => ({ ...cur, envKeysText: e.target.value }))}
          />
        </label>
      </div>

      <div className="api-profile-form-actions">
        <button type="submit" className="settings-inline-button is-primary" disabled={busy}>
          {form.editingId ? "保存修改" : "添加 MCP"}
        </button>
        <button type="button" className="settings-inline-button" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </form>
  );
}
