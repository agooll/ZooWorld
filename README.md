# Zoo World

**个人 AI Agent 与多智能体协作工作台** · Personal Agent & Multi-Agent Workspace

Zoo World 将聊天、多个 Bot 的协作、长程任务、上下文管理、长期记忆、工具调用及人工审批整合在同一工作台中。核心设计是将持久化任务状态与本机执行环境分离：控制面负责任务编排、事件同步和状态恢复，Daemon 负责连接模型、执行本机工具及管理代码工作区。

> 当前版本：`0.1.0`（开发阶段）。本文于 2026-12-16 按当前源码更新。功能列表描述仓库中的已实现模块与自动化测试覆盖，依赖真实外部账号、Docker 实机或系统硬件交互的场景见[能力演进与真机核验边界](docs/ZooWorld-能力演进待执行清单.md)。
>
> Zoo World 原名 Aster Personal Agent。为保持配置、协议及历史数据兼容，部分 npm 包名、内部类型、环境变量和数据文件仍使用 `aster` 前缀。

## 核心能力

| 能力 | 当前实现 |
|---|---|
| Personal Agent 运行时 | 控制面（Workers + SQLite DO）与本机执行面（Node.js Daemon 反向 WebSocket）分离；多执行机能力路由与离线幂等排队（Multi-Node Daemon Pool）；支持条件等待（`wait_until`）、延时回查、定时 Routine、实时 Steer/中断改道与外部事件触发器（Webhook HMAC-SHA256 / RSS / 网页监控） |
| Multi-Agent 协作与长程任务 | 多 Bot 独立人格/模型/权限/技能与独立会话；私聊、群聊、定向 @ / 启发式+LLM 智能路由、协调者与跨模型复核（`ask_model`）；证据化跨 Bot 交接（长报告分段回读）；Goal 步骤依赖 DAG、检查点、**Time-Travel 节点/步骤事务分叉**、Boost 预算/循环熔断及六角色 Worktree/副本隔离并行开发与哈希防篡改回写 |
| 分层记忆注入与上下文工程 | 模型窗口分区预算、`min(75%, 160K)` 主动压缩与红线保留；基于 `memory_version` 的续用会话增量 Delta 注入与分层装配（用户画像/召回记忆/负反馈/断点）；`global / user / room / thread` 四级作用域隔离、**Embedding + BM25 + RRF 混合语义检索**（30s 失败冷却自动降级词法）、无冲突自动采纳/冲突人工确认与夜间 Dream 整理 |
| 隐私安全与可控性 | 控制面零明文密钥；出站 **DLP 可逆脱敏与隐私路由**（私钥/API Key/身份证/银行卡校验，支持 `off / redact / force_local / block` 涉密切本地模型）；Sentinel 高危红线、脚本 SHA-256 防篡改校验、非 Git 目录文件快照一键回滚、高风险动作 Dry-Run 预演与实测/估算分离费用账单硬熔断 |
| 模型引擎、工具与评测 | Multi-ACP（8 种预设 + 自定义）+ 本机 Pi RPC + 槽级独立进程/Watchdog 与 DSML 流式净化；22 个内置 MCP 工具与构建期实启校验、受控浏览器人工接管、文档处理/OCR、内置 Agent 回归评测库（Agent Eval）与 `doctor` / `smoke` 诊断门禁 |
| 客户端与生态 | Web、Electron Windows 桌面（全局快速捕获、协同编辑画布、托盘后台）、PWA、Android 外壳；Feishu/Telegram/DingTalk/WeCom、IMAP/SMTP 与 CalDAV 日历同步 |

### 架构总览

```mermaid
flowchart LR
  subgraph Client["交互层"]
    Web["Web / PWA"]
    Desktop["Electron 桌面"]
    Mobile["Android 外壳"]
  end
  subgraph Control["控制面：apps/worker"]
    Router["HTTP / SSE"]
    DO["PersonalAgentDO + SQLite"]
    State["Turns / Rooms / Goals / Routines"]
    Context["Context Budget / Compaction / Handoff / Memory"]
    Router --> DO
    DO --> State
    DO --> Context
  end
  subgraph Execute["执行面：apps/daemon"]
    Daemon["Node.js Daemon"]
    ACP["多 ACP 引擎"]
    Pi["Pi RPC"]
    Tools["MCP / Skills / 浏览器 / 文件 / Git"]
    Daemon --> ACP
    Daemon --> Pi
    Daemon --> Tools
  end
  Web <--> Router
  Desktop <--> Router
  Mobile <--> Router
  DO <-->|"WebSocket"| Daemon
```

- **控制面**：Cloudflare Worker + SQLite Durable Objects，可运行在云端或本机 Miniflare。持久化会话、目标、审批、记忆、交接、调度、消息通道及执行事件；通过 SSE 支持客户端同步。
- **执行面**：本机 Daemon 反向连接控制面，将轮次路由到 ACP 或 Pi RPC，维护会话、工具权限、执行状态及工作区。云端在线不能替代本机 Daemon 在线。
- **安全边界**：控制面不保存模型 API Key 明文，模型凭据由执行机环境变量或桌面本机密钥存储提供。工具输出、附件和交付证据可能随授权的任务流程进入状态记录；不要把“本机执行”理解成所有数据永不离开机器。
- **可恢复与可观测**：区分执行失败、停止和副作用不确定的结果；通过持久化检查点、回查、事件重放与人工确认恢复，不将未知结果当作成功，也不承诺任意外部操作均可自动恢复。

### 长程任务与多 Agent 协作

普通聊天支持发送下一轮队列消息、在引擎支持时实时引导当前轮、或中断并改道。群聊支持手动 @、智能路由、协调者及自动接力，交接记录保存上游消息、选取片段和验证/产物证据。无法完整传递的证据需要补读或暴露缺失，不把摘要等同于原始证据。

- **Goal**：结构化多步骤目标、依赖、步骤预算、检查点、验证探针、人工审核及增量重规划。适合有明确交付物、可拆解和可验收的工作。
- **Boost**：解除一般会话/群聊的固定轮次与部分运行计数限制，并保留 Token / 费用预算（已配置且引擎能够上报时）、无进展、重复错误及来回循环检测。不是无条件无限执行，也不是提高工具权限的开关。
- **Turbo**：按工具策略处理审批，和 Boost 的任务持续性是两个不同维度。
- **Routines / 回查**：定时调度、单次任务、文件夹事件与条件回查；任务实际执行依赖可用 Daemon、引擎、权限和来源校验。
- **收件箱与总览**：集中待审批、待确认记忆、受阻目标；总览提供后台任务状态以及暂停操作。

### 上下文治理与分层记忆注入

`context-budget.ts` 按模型规格计算可用窗口，预留输出和协议开销，区分必需任务约束、上游证据、检查点、记忆及普通历史。Token 估算和模型实际用量分开记录。主动压缩触发判断使用模型窗口的 75% 与 160,000 Token 中较小的阈值；支持 `/compact` 或上下文面板手动触发。

`context-compaction.ts` 与 `turn-context.ts` 在压缩前提取纠正与画像信息并逐字保留用户红线禁令；续用会话时基于 `memory_version` 与 `last_memory_synced_at` 执行**增量记忆 Delta 注入**（避免全量重灌），并分层装配用户画像、召回记忆、置顶重点、负反馈信号与上次中断断点上下文。

长期记忆支持 `proposed`、`accepted`、`rejected`、`superseded` 等状态及 `global / user / room / thread` 四级作用域隔离（群聊事实强锁 `room` 防止污染个人全局画像）。检索端已实现 **Embedding + BM25 + RRF 混合语义召回**（`memory-semantic.ts` / `memory-index.ts`，支持本地 Ollama / LM Studio 自动探测、内容哈希向量缓存，以及 Embedding 不可用时 30s 冷却自动降级词法），结合相关度、时效及置信度排序；Memory Dream 负责生成去重/合并/冲突/过期建议。执行详情记录本轮选中的记忆 ID 与来源，不披露完整记忆正文。

### 工具、权限与模型

- 预设 ACP 引擎：OpenCode、Claude Code、Codex、Gemini CLI、GitHub Copilot、Goose、Qwen Code、Kimi CLI。各引擎需要自行安装、登录并验证实际能力；可通过配置增加自定义 ACP。
- Pi RPC 接入 OpenAI-compatible、Anthropic Messages、Google Generative AI 协议；支持本机 Ollama / LM Studio 预设、API 连通性检测、模型目录发现。实际可用模型以提供方返回及本机授权为准。
- 外部 MCP 支持 stdio/http，受权限策略、变量白名单和执行模式限制；不会保证任意导入插件都兼容。受控浏览器的导航与操作、实时预览和人工接管由本机执行；登录/MFA 等由用户完成。
- 支持 PDF、Word（DOCX）、Excel（XLSX）、PowerPoint（PPTX）的读取、生成、文字替换与导出。扫描 PDF 和图片可按页做中英文 OCR。聊天回复显示文件名、文字预览和下载链接。另支持 Markdown、CSV、代码、HTML 预览及工作区 Diff。

### 模型推理档位

在聊天输入框底部、发送按钮旁可直接切换模型及推理档位，顶部运行配置也保留选择入口。选择当前模型支持的级别，下轮消息生效。ACP 模型会读取引擎实际公开的档位。API/Pi 模型根据已知提供方模型能力展示选项，由执行端在发送提示词前设置并回读确认。OpenCode Go 的 DeepSeek V4.1 Flash 支持 Low、High、Max，默认 High；其他模型以其可用档位为准。

### 记忆自动采纳与隔离

普通记忆自动保存；同范围冲突与证据不足的全体共享记忆才需确认。群聊事实绑定原房间，后台分会话提取，夜间整理不会混合不同归属。详见[记忆修复与验收](docs/ZooWorld-记忆隔离与自动采纳修复.md)。

### 功能回归

内置工具的注册、审批、执行及桌面打包检查已纳入回归测试。详见[功能闭环回归](docs/ZooWorld-功能闭环回归.md)。

### 工作台

点击输入框旁的文件图标，可检索和对比文件版本、分析表格、检索本地笔记、管理记忆并保存会话技能。新建「六角色并行开发组」后，在目标面板选择「六角色并行计划」可安排前后端并行开发、集成测试和独立验收。详见[工作台使用与验收](docs/ZooWorld-工作台与能力验收.md)。

### 使用文档工具

在有工具权限的机器人中选择执行或学习模式，上传附件后直接说明要生成的格式。例如「识别扫描件第 2 页，整理成可编辑的 Word」或「把这份月报里的 2025 替换为 2026，另存副本，再导出 PDF」。同一轮可以继续使用已生成的文件。下一轮如需修改，请重新附上原文件。

| 工具 | 用途 |
| --- | --- |
| `document_read` | 提取文字，长文可通过 offset 继续，PDF 可指定页码 |
| `document_create` | 以正文、二维行数据或分页面内容生成文件 |
| `document_edit` | 在副本中替换连续文字，保留 Office 其他内容。跨样式文字、数值和公式不支持直接替换 |
| `document_convert` | 将提取的正文重排为 PDF、DOCX、XLSX、PPTX、TXT 或 Markdown |
| `document_ocr` | 用本地简体中文和英文语言包识别 PNG、JPEG、WebP 或单页 PDF |
| `document_export` | 从正文导出文件，或将同格式文件复制到聊天 |

注意单个附件限 4 MB，每次最多上传 4 个。Excel 文本提取只展示前 20 张表、每表前 200 行。转换和 PDF 编辑会重新排版，图片、公式、复杂表格和原始样式可能丢失。旧版 DOC、XLS、PPT 请先另存为新版格式。OCR 在执行机上运行，提取文字可能随会话发送给模型。若中文 PDF 缺字，可在执行机设置 ZOO_DOCUMENT_FONT 指向支持对应字符的字体文件。
- 工具授权、审计和作用域限制由 Worker、Daemon 及适配器共同实施。生产环境务必使用独立访问口令和 Daemon 连接密钥，限制工具、浏览器与外部通道的范围。

## 技术栈

| 模块 | 技术 |
|---|---|
| `apps/web` | React 19、Vite 6、TypeScript、SSE |
| `apps/worker` | Cloudflare Workers、Durable Objects SQLite、TypeScript、Wrangler |
| `apps/daemon` | Node.js 24+、WebSocket、ACP、`@earendil-works/pi-coding-agent` |
| `apps/desktop` | Electron 45、Miniflare、esbuild、Windows 桌面启动器 |
| `apps/launcher` | Rust 2024 Edition 源码开发编排启动器 |
| `packages/protocol` | 共享 TypeScript 类型、协议和校验 |
| `mobile` | Capacitor 6 Android 外壳（独立 npm 工程） |

## 目录结构

```text
.
├── apps/
│   ├── web/           # 界面、组件、客户端状态与 API
│   ├── worker/        # HTTP/SSE、持久化状态与任务编排
│   ├── daemon/        # 本机模型执行、工具、工作区
│   ├── desktop/       # Electron 主进程、IPC、安全存储、悬浮窗
│   └── launcher/      # Rust 三服务开发启动器
├── packages/protocol/ # 共享协议与契约（内部 @aster/* 命名）
├── mobile/            # Android 外壳及移动安装说明
├── scripts/           # 运行时检查、桌面打包、架构与重复代码守卫
├── docs/              # 路线图、交互与诊断文档
├── .github/workflows/ # CI、手动 Android APK 构建
└── package.json
```

## 快速开始

### 环境要求

- Node.js 24+，随 Node.js 安装的 npm。
- 源码一键启动需要 Rust/Cargo；桌面包需要 Windows x64 环境。
- 使用 ACP 时安装并登录对应命令行引擎；使用 API 模型时准备本人有权使用的 API 密钥。外部浏览器或消息通道按需配置。

```sh
npm ci
npm run check:runtime
npm run typecheck
```

### 方式 A：直接启动 Windows 桌面版

```sh
npm run dev:desktop
```

免安装目录版：`npm run package:desktop`；支持远程更新的正式 Windows 安装版：`npm run package:desktop:installer`，输出位于 `release/`。客户端定期检查 GitHub Releases，用户确认下载及重启后安装。详情见 [桌面版文档](apps/desktop/README.md)。

### 方式 B：源码一键启动 Web 工作区

安装 Rust 后运行：

```sh
npm run dev:rust
```

也可以自定义目录：

```sh
cargo run --manifest-path apps/launcher/Cargo.toml -- --workspace "/path/to/your-project" --no-open
```

### 方式 C：三终端开发

```sh
# 终端 1：本地 Worker
npm run dev:worker
# 终端 2：Daemon
npm run dev:daemon -- --workspace "/path/to/your-project"
# 终端 3：Web UI
npm run dev:web
```

访问 [http://127.0.0.1:5199](http://127.0.0.1:5199)。Worker 开发地址为 `http://127.0.0.1:8787`；前端开发服务器将 API 代理到 Worker。这两个开发服务默认仅监听 loopback。

### 配置模型与自定义 ACP

进入「设置 → AI 与机器人 → AI 提供方」，配置 API 或查看 ACP 引擎；「默认模型」「机器人」分别设置全局与 Bot 生效模型。桌面本地模式可以录入本机密钥；网页或远端执行使用执行机环境变量授权。

自定义 ACP 可在 Daemon 数据目录（默认 `~/.aster`，可用 `ASTER_DATA_DIR` 覆盖）设置 `acp-engines.local.json`：

```json
{
  "engines": [
    {
      "id": "custom-acp",
      "name": "Custom ACP",
      "command": "your-local-acp",
      "args": [],
      "enabled": true
    }
  ]
}
```

### Cloudflare 部署（可选）

准备独立的 `USER_TOKEN`、`DAEMON_TOKEN`（各至少 32 字符，不提交到 Git），登录 Wrangler，并设置生产环境 Secret：

```sh
npx wrangler secret put USER_TOKEN --config apps/worker/wrangler.jsonc --env production
npx wrangler secret put DAEMON_TOKEN --config apps/worker/wrangler.jsonc --env production
npm run build
npm run deploy --workspace @aster/worker
```

部署后使用实际域名和本机环境变量启动 Daemon。例如 PowerShell：

```powershell
$env:CLOUD_URL = "wss://your-worker.example/api/daemon/connect"
# 先在本机安全地设置 DAEMON_TOKEN 环境变量，再运行：
npm run dev:daemon -- --workspace "D:/work"
```

浏览器访问自己的 HTTPS 域名并登录。手机可使用同一云端状态，或参见 [手机端文档](mobile/README.md)。不要上传真实部署地址、用户访问口令、模型密钥、运行数据及工作目录。

## 工程质量与验证

```sh
npm run doctor             # 统一环境诊断与依赖/MCP/引擎自检（支持 --json / --offline）
npm run smoke:capabilities # 隔离临时目录端到端能力冒烟与真机核对单
npm run typecheck          # 各 TypeScript workspace 类型检查
npm test                   # Web / Worker / Daemon 全仓自动化测试
npm run build              # workspace 构建
npm run check:file-limits  # 源码行数守卫
npm run check:duplicates   # 重复代码基线检查
npm run check:archify      # Archify 架构门禁，需配置对应 CLI
```

[CI](.github/workflows/ci.yml) 包含依赖安装、类型检查、单元测试、构建及质量门禁；桌面构建同时实启打包后的 MCP 进程核验 22 个内置工具的 `tools/list` 注册表与 Schema。当前全仓覆盖 Worker、Daemon、Web、Desktop 与 Doctor **490+ 项自动化回归测试**；依赖真实外部账号、Docker 实机或系统硬件交互的验收边界详见[能力演进与验收清单](docs/ZooWorld-能力演进待执行清单.md)。

## 主要 API 入口

下表为常用接口族；具体 HTTP 方法、请求体和权限以 `apps/worker/src/http-router*.ts` 与 `packages/protocol/src/` 为准。

| 类别 | 接口 |
|---|---|
| 初始化、认证与事件 | `/api/health`、`/api/session`、`/api/bootstrap`、`/api/events` |
| Bot 与协作房间 | `/api/bots`、`/api/rooms`、`/api/rooms/:id/topics`、`/api/rooms/:id/rounds/continue` |
| 会话 | `/api/threads`、`/api/threads/:id/messages`、`/api/threads/:id/steer`、`/api/threads/:id/interrupt`、`/api/threads/:id/fork` |
| 长程目标与自治 | `/api/goals`、`/api/goals/draft`、`/api/autonomy/state`、`/api/threads/:id/boost`、`/api/threads/:id/todos` |
| 上下文与追踪 | `/api/threads/:id/context`、`/api/threads/:id/trace`、`/api/threads/:id/compact`、`/api/threads/:id/compactions` |
| 长期记忆 | `/api/memories`、`/api/memories/:id/decision`、`/api/memories/:id/supersede`、`/api/memories/dreams` |
| 工作区变更 | `/api/threads/:id/changes`、`/api/threads/:id/changes/revert`、`/api/threads/:id/changes/commit` |
| 权限、定时任务与设置 | `/api/approvals/:id`、`/api/approval-grants`、`/api/approval-audit`、`/api/routines`、`/api/settings` |
| 提供方、生态、通道 | `/api/api-profiles`、`/api/acp-engines`、`/api/ecosystem`、`/api/channels` |
| 状态备份与执行机 | `/api/sync/export`、`/api/sync/import`、`/api/daemon/status`、`/api/daemon/connect`（WebSocket） |

## 文档导航

- [能力演进与验收清单（W0–W3）](docs/ZooWorld-能力演进待执行清单.md)
- [工作台与并行开发验收](docs/ZooWorld-工作台与能力验收.md)
- [记忆隔离与自动采纳修复](docs/ZooWorld-记忆隔离与自动采纳修复.md)
- [功能闭环回归](docs/ZooWorld-功能闭环回归.md)
- [Windows 桌面版](apps/desktop/README.md)
- [PWA 与 Android 客户端](mobile/README.md)
- [产品路线图与验收边界](docs/roadmap-backlog.md)
- [设置页现状与优化清单](docs/settings-cleanup-report.md)
- [执行过程诊断说明](docs/执行过程诊断说明.md)
- [群聊与运行交互优化记录](优化.md)

## 许可

本项目采用 [MIT License](LICENSE)。外部引擎、模型供应商及第三方组件遵循各自的协议和使用条款。
