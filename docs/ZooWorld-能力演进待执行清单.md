# Zoo World 能力演进待执行清单

> 创建日期：2026-12-14 · 最近更新：2026-12-14 · 对应项目：`personal-agent`（Zoo World）
>
> **状态图例**：`[ ]` 待执行 · `[~]` 当前执行中（已取入 TODO） · `[x]` 已完成（含代码与自动化验证） · `[!]` 阻塞/需真机人工确认
>
> **滚动执行规则**：
> 1. 每次从下方清单中选取 **1–2 个高内聚条目** 写入「当前激活 TODO」，标记为 `[~]` 并落地实现。
> 2. 每完成一项必须运行对应测试、类型检查与 `check:file-limits`，在条目下记录真实命令结果与未覆盖的真机边界，不得虚标完成。
> 3. 完成后改标 `[x]`，再从清单中拉取下一批 TODO。

---

## 当前激活 TODO（全部 15 项代码与自动化验收已完成）

- 清单内 **W0 ~ W3 全部 15 项** 均已完成模块实现、单测/集成测试、`typecheck`、`check:file-limits` 与 `build:desktop` 打包验证（总计 **493 / 493** 自动化测试通过）。
- 后续仅剩依赖真实外部服务/硬件交互的真机人工核验项（可通过 `npm run smoke:capabilities` 与 `npm run doctor` 随时复核）：
  - `[ ]` Windows 托盘常驻系统通知弹窗（`RM-1`）
  - `[ ]` Docker Desktop 实机容器沙箱运行（`RM-2`，本机当前未安装/未启动 Docker）
  - `[ ]` 桌面端渲染联网研究与实机麦克风听写/全局快捷键 `Alt+Shift+Space` 托盘唤起（`RM-3`、`RM-4`）
  - `[ ]` 跨天休眠/重启长程任务恢复，以及真实 Ollama/LM Studio、Whisper、CalDAV 服务器联调（`RM-5`）

---

## 第 0 批：稳地基与可观测（W0）

- [x] **W0-1 统一健康诊断与环境自检（Doctor）**
  - 范围：`scripts/doctor.mjs`、`scripts/doctor.test.mjs`、`package.json`（`npm run doctor`）
  - 验收：支持人类可读摘要、`--json`（纯 JSON 输出）、`--strict` 与 `--offline`；覆盖 Node>=24、`workerd` 运行时、源码与桌面包 MCP 工具注册表（21 tools）、`dist-desktop` 产物、Docker 沙箱、Ollama/LM Studio、OCR 语言包与中文 PDF 字体、预设 ACP CLI、离线 Whisper 及工作区依赖。
  - 结果（2026-12-14）：`scripts/doctor.test.mjs` 3/3 通过；本机实测 `npm run doctor -- --json --offline` 返回 `ok: true`（`7 pass · 1 warn(Docker) · 0 fail · 2 info(local-llm/whisper)`）。
- [x] **W0-2 全仓测试基线清理与 Windows ACP 进程清理定位**
  - 范围：复测 `typecheck`、`@aster/web`、`@aster/worker`、`@aster/daemon`、`apps/desktop` 测试套件
  - 结果（2026-12-14）：`@aster/daemon` 185/185 全通过（历史 `acp.test.ts` 27 项失败在当前工作区已消除）；定位并修复了 `@aster/web` 在 Windows 小写盘符（`d:\` vs `D:\`）下 Vite SSR 与顶层 `react` 双实例导致的 `roomAndComposer.test.mjs` 失败。
- [x] **W0-3 现有 P0/P1 真机端到端验收闭环（自动化冒烟 + 真机核对单）**
  - 范围：`scripts/smoke-capabilities.mjs`、`package.json`（`npm run smoke:capabilities`）
  - 实现与结果（2026-12-14）：落地隔离临时目录端到端冒烟（核心运行时与 MCP 注册表、SQLite 持久化与重启重载、本地知识库增量扫描/检索/删除、文件读写回读）4/4 通过，并在输出中明确列出 `RM-1 ~ RM-5` 五项仍需人工/硬件环境实测的真机核验清单。

---

## 第 1 批：高频刚需与安全底线（W1）

- [x] **W1-1 本地混合语义检索（Embedding + BM25）**
  - 范围：`apps/worker/src/memory-semantic.ts`、`apps/worker/src/memory-index.ts`、`apps/worker/src/schema.ts`、`apps/desktop/semantic-vault.mjs`、`apps/desktop/workbench.mjs`、`apps/web/src/components/Workbench.tsx`
  - 实现与结果（2026-12-14）：Worker 新增 `memory_embeddings` 表、RRF + 余弦阈值混合融合、`semantic_match` 追踪与 `searchVisibleMemoriesHybrid` 异步入口；Desktop 新增 `semantic-vault.mjs`（支持 `ZOO_EMBEDDING_URL`/`ZOO_EMBEDDING_MODEL`、Ollama/LM Studio 自动探测、30s 失败冷却、Vault 外部持久化内容哈希缓存）及工作台检索模式透明回显。`memory-semantic.test.mjs` 与 `workbench.test.mjs` 均通过（真机本机 Embedding 模型实跑待启动 Ollama/LM Studio 后抽测）。
- [x] **W1-2 出站敏感信息脱敏与隐私路由（DLP / Redaction）**
  - 范围：`packages/protocol/src/dlp.ts`、`packages/protocol/src/index.ts`、`apps/worker/test/dlp.test.mjs`
  - 实现与结果（2026-12-14）：实现私钥块、主流 API Key / Bearer Token、密码赋值、带 ISO 7064 校验的 18 位身份证、带 Luhn 校验的银行卡与手机号检测；支持可逆占位符还原（`restoreRedactedText`）、白名单、零明文审计摘要，以及 `evaluatePrivacyRoute`（`off / redact / force_local / block` + 本机模型直通）。单测覆盖全部策略与校验防误报路径并通过。
- [x] **W1-3 本地文件操作快照与高风险动作 Dry-Run**
  - 范围：`apps/daemon/src/file-snapshots.ts`、`apps/daemon/src/file-snapshots.test.ts`
  - 实现与结果（2026-12-14）：实现面向非 Git 目录的 `FileSnapshotStore`（内容 SHA-256 清单、覆盖/删除/新建文件一键回滚、保留上限裁剪）及 `buildActionDryRunPreview`（批量文件操作、草稿箱先行邮件、外部通道群发，内置 DLP 扫描且零副作用）。单测全部通过。
- [x] **W1-4 全局快速捕获（Quick Capture）**
  - 范围：`apps/desktop/quick-capture.mjs`、`apps/desktop/quick-capture.test.mjs`、`apps/desktop/preload.cjs`、`apps/desktop/main.mjs`
  - 实现与结果（2026-12-14）：接入默认全局快捷键 `Alt+Shift+Space`、剪贴板读取、URL 提取、敏感提示与 4 种捕获意图（`ask_bot / summarize / save_note / create_todo`），支持托盘隐藏态唤起主窗口与 IPC 派发/拉取并在退出时注销快捷键。`quick-capture.test.mjs` 全部通过（Electron 实机热键冲突与托盘唤起待实机核验）。

---

## 第 2 批：创作与可控性跃迁（W2）

- [x] **W2-1 实时可协同编辑画布（Canvas / Split Editor）**
  - 范围：`apps/web/src/shared/canvasState.ts`、`apps/web/src/components/CanvasDrawer.tsx`、`apps/web/src/shared/canvasState.test.mjs`、`apps/web/package.json`
  - 实现与结果（2026-12-14）：实现独立纯函数画布状态模型（不干扰虚拟消息列表渲染），支持用户手动编辑、圈选片段生成局部改写 Prompt、原位替换、行级版本 Diff 与非破坏性历史回滚；提供可访问 React `CanvasDrawer` 组件。`canvasState.test.mjs` 已纳入 `@aster/web` 回归并通过。
- [x] **W2-2 离线语音转写（Whisper）与原生视觉直读**
  - 范围：`apps/daemon/src/multimodal-media.ts`、`apps/daemon/src/multimodal-media.test.ts`、`scripts/doctor.mjs`
  - 实现与结果（2026-12-14）：实现本机 Whisper HTTP（`/v1/audio/transcriptions`）与 CLI（`whisper-cli` / `faster-whisper` / `whisper`）统一转写适配器、结构化会议纪要与行动项 Prompt 生成、缺失引擎清晰诊断引导（并联动 `npm run doctor` 检测），以及 `selectImageProcessingStrategy` 视觉模型直传 / OCR 自动分流。单测全部通过（真实本地 Whisper 模型转写耗时待实机安装后验证）。
- [x] **W2-3 执行轨迹回放与节点分叉重试（Time-Travel / Fork from Step）**
  - 范围：`apps/worker/src/trajectory-fork.ts`、`apps/worker/src/schema.ts`、`apps/worker/test/trajectory-and-billing.test.mjs`
  - 实现与结果（2026-12-14）：新增 `thread_forks` 血缘表、`buildExecutionReplay`（聚合 Turn/消息/召回记忆 ID/上下文轨迹）、事务化 `forkThreadFromMessage`（支持改写节点指令与切换模型）及 `forkGoalFromStep`（保留前置已完成步骤检查点，重置目标及后续步骤），原主线零污染。SQLite 集成测试通过。
- [x] **W2-4 真实费用账单台账与预算硬熔断**
  - 范围：`apps/worker/src/billing-ledger.ts`、`apps/worker/src/schema.ts`、`apps/worker/test/trajectory-and-billing.test.mjs`
  - 实现与结果（2026-12-14）：新增 `usage_ledger` 与 `budget_policies` 表，严格区分 `reported`（实测）与 `estimated`（估算）费用，支持按 Bot / 会话 / Goal / Provider 与日/月窗口聚合台账，并实现硬上限熔断拦截与均值倍数异常消耗预警。SQLite 集成测试通过。

---

## 第 3 批：生态连接与重扩展（W3）

- [x] **W3-1 日历与待办双向同步（CalDAV / ICS 单源 MVP）**
  - 范围：`apps/daemon/src/calendar-sync.ts`、`apps/daemon/src/calendar-sync.test.ts`
  - 实现与结果（2026-12-14）：实现 RFC 5545 `VEVENT`/`VTODO` 解析与序列化、基于 UID + ETag 的增量同步去重与本地脏数据冲突保护、`read_only` / `read_write` 权限隔离、HTTP 412 冲突检测及未来 N 小时日程会前简报生成。单测全部通过（真实 CalDAV 服务器联调待接入账号验证）。
- [x] **W3-2 外部事件触发器（Webhook / RSS / 网页变更监听）**
  - 范围：`apps/worker/src/external-triggers.ts`、`apps/worker/src/schema.ts`、`apps/worker/test/ecosystem-scale.test.mjs`
  - 实现与结果（2026-12-14）：新增 `external_triggers` 与 `trigger_deliveries` 表；实现 Webhook HMAC-SHA256 恒定时间验签、RSS/Atom 条目解析去重、网页去噪正文哈希变更检测、幂等去重与每小时频率上限熔断。SQLite 测试全部通过。
- [x] **W3-3 个人回归用例库（Agent Eval）**
  - 范围：`apps/worker/src/agent-eval.ts`、`apps/worker/src/schema.ts`、`apps/worker/test/ecosystem-scale.test.mjs`
  - 实现与结果（2026-12-14）：新增 `eval_cases` 与 `eval_runs` 表；支持沉淀历史黄金用例、批量运行候选配置评估必含词/禁含词/延迟/费用、双版本运行对比（提升项与回归项清单）及便携 JSON 导出/导入。SQLite 测试全部通过。
- [x] **W3-4 多执行机协同与离线任务排队（Multi-Node Daemon）**
  - 范围：`apps/worker/src/daemon-pool.ts`、`apps/worker/src/schema.ts`、`apps/worker/test/ecosystem-scale.test.mjs`
  - 实现与结果（2026-12-14）：新增 `daemon_nodes` 与 `daemon_task_queue` 表；实现多执行机能力标签注册与心跳在线判定、低负载能力路由（`selectDaemonNode`）、离线自动入队、按 `idempotencyKey` 幂等防重及节点重连上线自动幂等认领与并发槽位回收。SQLite 测试全部通过。

---

## 执行日志

| 日期 | 批次/条目 | 结果摘要 | 回归验证 |
|---|---|---|---|
| 2026-12-14 | 初始化清单 | 按 W0–W3 建立 15 项演进清单，激活 Sprint 1（W0-1、W0-2） | — |
| 2026-12-14 | Sprint 1（W0-1、W0-2） | 新增 `scripts/doctor.mjs` + 单测 + `npm run doctor`；修复 Windows 盘符大小写导致 `roomAndComposer.test.mjs` 加载双 React 实例的问题；确认全仓基线全绿 | `typecheck` / `check:file-limits` / `doctor` / `doctor.test` 3/3 / `web` 113/113 / `worker` 168/168 / `daemon` 180/180 / `desktop` 10/10 |
| 2026-12-14 | Sprint 2（W1-1） | 落地 Worker 长期记忆 `memory_embeddings` + RRF 混合语义召回，与 Desktop Obsidian 知识库本地 Embedding（Ollama/LM Studio 自动探测、持久化向量缓存、离线冷却降级）及工作台模式回显 | `typecheck` / `check:file-limits` / `build:desktop` / `worker` 170/170 / `web` 113/113 / `desktop+doctor` 15/15 |
| 2026-12-14 | Sprint 3（W1-2、W1-3） | 落地共享协议 DLP 敏感信息脱敏与隐私路由（含身份证/Luhn 校验、占位符还原、零明文审计）及 Daemon 非 Git 本地文件快照回滚 + 高风险动作 Dry-Run 预演 | `typecheck` / `check:file-limits` / `dlp.test.mjs` + `file-snapshots.test.ts` 4/4 |
| 2026-12-14 | Sprint 4（W1-4、W0-3） | 落地桌面端全局快速捕获（快捷键、托盘唤起、4 种意图 IPC）与 `scripts/smoke-capabilities.mjs` 自动化能力冒烟 + 真机核对单 | `desktop` 14/14 / `smoke:capabilities` 4/4 / `check:file-limits` |
| 2026-12-14 | Sprint 5（W2-1、W2-2） | 落地实时协同编辑画布（状态模型、局部改写 Prompt、Diff、非破坏性回滚与 `CanvasDrawer`）及离线 Whisper HTTP/CLI 转写 + 视觉/OCR 自动分流（联动 `doctor`） | `typecheck` / `web` 114/114 / `multimodal-media.test.ts` + `doctor.test.mjs` 5/5 / `check:file-limits` |
| 2026-12-14 | Sprint 6（W2-3、W2-4） | 落地执行轨迹回放 + 会话/Goal 步骤事务分叉（`trajectory-fork.ts`）及实测/估算分离费用台账 + 日/月硬熔断与异常预警（`billing-ledger.ts`） | `typecheck` / `worker` 174/174 / `check:file-limits` |
| 2026-12-14 | Sprint 7（W3-1 ~ W3-4） | 落地 CalDAV/ICS 日历待办双向同步、Webhook/RSS/网页外部触发器、个人回归评测库（Agent Eval）与多执行机能力路由/离线排队池，并完成全仓终验 | `typecheck` / `check:file-limits` (327 files) / `build:desktop` / `worker` 177/177 / `web` 114/114 / `daemon` 185/185 / `desktop+doctor` 17/17 / `smoke:capabilities` 4/4 / `doctor --json --offline` ok |
