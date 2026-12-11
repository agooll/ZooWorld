# Zoo World 产品路线图与验收边界

> 最近核对：2026-12-11。本文取代早期 Aster 分阶段待办的状态描述，保留原有目标并以当前仓库实现为准。对标 PiBot / OpenMausBot 的记录属于产品研究与迭代方向，不表示功能完全等同。
>
> **状态约定**：「已实现」意味着当前源码中已有入口及执行链路；「待验收」意味着尚不能仅凭代码或单元测试宣称真实运行通过；「待改进」表示当前仍需后续实现或优化。不得以旧验收截图或历史测试报告证明当前版本实机通过。

## 一、现状总览

| 方向 | 当前进度 | 实现依据 | 尚需验收 |
|---|---|---|---|
| 多引擎与外部 MCP | 已实现 | `acp-registry.ts`、`turn-runner.ts`、`ecosystem-mcp.ts`、`pi-policy.ts` | 各种真实 ACP / Pi、stdio/http 插件的兼容及鉴权 |
| Provider 与模型发现 | 已实现 | `providerCatalog.ts`、`SettingsProvidersTab.tsx`、`api-model-directory.ts` | 实际供应商与模型目录、无密钥本地服务 |
| 权限与执行边界 | 已实现 | `permissions-policy.ts`、`acp-permissions.ts`、`turbo-tools.ts` | 多 Bot 权限隔离、外部工具、断连和审批边界 |
| 群聊互动与实时引导 | 已实现 | `Composer.tsx`、`RoomChatControls.tsx`、`room-decision.ts` | 独立真实引擎的 Steer 行为、跨话题交接 |
| Goal / 长程任务 / Boost | 已实现 | `goal-engine.ts`、`goal-verification.ts`、`autonomy-service.ts`、`boost-guard.ts` | 长时间运行、服务重启、条件唤醒及副作用不确定场景 |
| 上下文管理 | 已实现 | `context-budget.ts`、`context-compaction.ts`、`handoff-store.ts` | 多窗口、多语言长历史压缩质量、交接证据完整性 |
| 长期记忆 | 已实现 | `memory-index.ts`、`memory-extractor.ts`、`memory-dream.ts` | 实际记忆召回效果、错误记忆和跨作用域泄漏评估 |
| 文档与产物 | 已实现 | `office-documents.ts`、`pdf-text.ts`、`ArtifactPreviewDrawer.tsx` | 复杂文档、异常格式、移动端预览 |
| 浏览器与 HITL | 已实现 | `controlled-browser.ts`、`cdp-browser.ts`、`BrowserPreviewPane.tsx` | 真实浏览器/引擎、权限和人工接管恢复 |
| 桌面及移动 | 已实现 | `apps/desktop/main.mjs`、`mobile/`、PWA manifest | Windows 打包、真机登录、托盘常驻、移动网络 |
| 自动化与外部通道 | 已实现 | `folder-watcher.ts`、`routines-service.ts`、`channels-service.ts`、`email-manager.ts` | 真实 webhook、邮箱服务、外部回执及重复投递 |
| 导入与迁移 | 已实现 | `bundle-md.ts`、`archive-import.ts`、`sync-store.ts` | 跨版本输出、重复导入、迁移时权限与密钥隔离 |

上述路径分别位于 `apps/worker/src`、`apps/daemon/src`、`apps/web/src/components`（含 settings / chat 子目录）或 `packages/protocol/src`。具体入口及发布说明见 [项目 README](../README.md)。

## 二、已落地的历史阶段

### Phase 1：闭环核心断点与界面减噪

- 外部 MCP 导入已不再停留在 Worker 配置层：具备 Worker 轮次下发、Daemon 过滤与 ACP/Pi 运行时适配。执行模式及环境变量白名单仍生效。
- 权限矩阵区分文件、Shell、连接器、计算机/浏览器等能力；浏览器落地后 `computer` 分类重新启用。Turbo 不等同于把所有权限无条件放开。
- 本机 Ollama 和 LM Studio 预设、模型目录发现、OpenAI-compatible / Anthropic Messages / Google Generative AI 三类协议已存在。供应商预设列表的源码核对日期仍为 2026-11-14，因此不要宣称所有预设模型在目前真实可用。
- 聊天头部、普通回复、工具时间线、交付物摘要与异常回执已拆分；成功回复默认减少重复的运行回执。
- 设置仍有体验改进项，详见 [设置页报告](settings-cleanup-report.md)。

### Phase 2：文档、预览、群聊与受控浏览器

- Office Open XML（DOCX、XLSX、PPTX）与 PDF 文本解析、附件输入以及 Markdown/CSV/代码/HTML 预览和工作区 Diff 已有实现。Office 文本提取不等同于完整高保真渲染。
- 群聊智能决策、成员静音、@mention、协调者、话题管理及 `/setup` 人格向导已接入。
- 聊天输入统一支持排队、引导、中断改道；根据引擎能力展示可用模式，禁止把不支持实时引导的引擎标为可用。
- 受控浏览器已接入本机工具链，包含导航/操作、预览、人工接管与恢复，仍需要真实浏览器集成验证。

### Phase 3：桌面、主动工作与外部生态

- Windows 系统托盘、最小化常驻选项、开机启动偏好、悬浮窗与快速指令已有代码入口。
- 文件夹监听、定时 Routines、回查和条件等待支持主动触发；执行机离线或条件不满足时需正确等待，不应瞒报已经完成。
- Bot/团队 Markdown 配置包与 JSON 状态快照具备导入导出路径（密钥必须独立管理）。
- Telegram、Feishu、DingTalk、WeCom 与 IMAP/SMTP 邮件适配已有实现。每个真实渠道仍要验证凭据配置、回调认证、路由、去重和出站结果。
- PWA 与 Capacitor Android 工程已存在；Android Actions 只生成 Debug APK，不构成正式发布。

## 三、当前优先级：把个人 Agent 从功能集合变为可靠常驻助手

### P0 · 长程可靠性和交付证据

- [ ] 优先定位 Windows ACP 回归中的 27 个进程树清理失败；区分运行环境 taskkill 权限/行为与产品生命周期竞态，修复后在真实 Windows 重新验收。

- [ ] 按真实长程任务验收 Goal、Boost、回查、等待、定时任务与子任务的统一行为；至少覆盖 24 小时、Daemon 重连和 Worker 重启。
- [ ] 覆盖已经产生副作用但尚未回报的断线，验证不会自动重复执行；明确人工确认、检查点恢复和结果未知的入口。
- [ ] 验证跨 Bot 交接在大上下文、上游附件/产物、截断和证据缺失时的行为；检查接收方能否补读原文及引用正确产物版本。
- [ ] 验证用户暂停、终止及优先插队不会误取消其他话题或丢失排队消息。
- [ ] 检查 Boost 下显式 Token/费用预算、重复错误、无进展及来回循环守卫。不能仅以轮次数量增加作为成功指标。

### P1 · 上下文与记忆质量

- [ ] 建立可复现的长上下文评测：用户约束保留率、关键证据丢失率、摘要一致性、上下文窗口利用率、跨会话恢复正确率。
- [ ] 对结构化压缩、历史裁剪、记忆增量和执行引擎原生会话复用分别验证；不能以估算 Token 当作供应商真实用量。
- [ ] 建立长期记忆数据集：纠正信息、冲突、过期偏好、作用域、重复提议、Dream 整理、人机复核、删除。
- [ ] 优先验证当前词法召回的 Top-K 精确率与覆盖率，评估是否有必要升级混合/向量检索；尚未将向量数据库或语义 RAG 作为既有功能。
- [ ] 核验记忆与交接的权限隔离，避免群内 Bot 读取不属于自身作用域的个人或其他房间信息。

### P2 · 使用体验与分发

- [ ] 真实运行中验收聊天统一输入、队列/Steer 的回执及停止语义、群聊运行条、注意事项及创建 Bot 体验（见 [交互优化记录](../优化.md)）。
- [ ] 完善 Provider 表单减噪、密钥说明和错误状态，不隐藏安全限制。
- [ ] 完成真实 Windows Electron、托盘、开机启动、悬浮窗、远端模式、两个稳定版本间的 NSIS 自动升级和 Android 真机验收。
- [ ] 验证各消息通道与模型 Provider，形成明确兼容矩阵；核对发布包、签名、升级及用户数据迁移策略。

## 四、验证矩阵

| 领域 | 仓库中存在的测试 |
|---|---|
| 长程、回查、预算 | `apps/worker/test/boost-and-autonomy.test.mjs`、`routine-autonomy.test.mjs`、`goal-budget.test.mjs`、`checkpoint-recovery.test.mjs` |
| 上下文、交接 | `context-budget.test.mjs`、`context-compaction.test.mjs`、`handoff-evidence.test.mjs` |
| 记忆 | `memory-retrieval.test.mjs`、`memory-extraction.test.mjs`、`memory-evolution.test.mjs` |
| 群聊、Steer | `room-decision.test.mjs`、`steer.test.mjs`、`apps/daemon/src/pi-rpc-steer.test.ts`、`apps/web/src/components/chat/roomAndComposer.test.mjs` |
| 安全与生态 | `apps/worker/test/permissions-and-mcp.test.mjs`、`channels.test.mjs`、`apps/daemon/src/ecosystem-mcp.test.ts`、`controlled-browser.test.ts` |
| 模型与文档 | `apps/daemon/src/api-model-directory.test.ts`、`native-protocols.test.ts`、`office-documents.test.ts` |
| 交付 | [CI 工作流](../.github/workflows/ci.yml)、[Android 工作流](../.github/workflows/android-apk.yml) |

除绝对路径标注外，同类测试位于相应 workspace 的 test/ 或 src/。文件存在说明具有回归覆盖入口，不表示所有测试均已通过或已完成真实环境验收。一次完整验收应记录 Git commit、运行环境、模型与权限配置、命令、实际结果、失败和未覆盖项，而不是直接修改路线图勾选状态。

## 五、最新本地验证记录（2026-12-11）

基于源码提交 `4c84b79`，Node.js 24.12.0、Windows 本地执行环境，文档更新不改变产品源码。

| 命令 / workspace | 结果 |
|---|---|
| `npm run typecheck` | 通过（Daemon / Web / Worker） |
| `npm test` · Web | 98 / 98 通过 |
| `npm test` · Worker | 151 / 151 通过 |
| `npm test` · Daemon | 145 / 172 通过，27 失败 |
| 全仓测试合计 | 394 / 421 通过，27 失败；退出码 1 |

Daemon 的失败均位于 `src/acp.test.ts`，主要由 Windows 子进程树清理时 `taskkill` 返回退出码 1 引发，其中一条预期 fixture 清理错误的断言也被不同的实际清理异常影响。尚不能确认这些失败是受限执行环境造成还是生命周期实现问题，需要在真实 Windows 环境复测和定位。不要将全仓测试宣称为通过。

本次未重新运行生产构建、真实 Electron/Android、外部消息通道及长程端到端任务，因此不将这些记为验收通过。
