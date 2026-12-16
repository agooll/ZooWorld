# Zoo World 功能闭环回归

记录 2026-12-13 发现的功能断链与验收方法。每个内置工具由协议、执行器、审批、服务端处理器、状态事件及界面共同组成。

| 问题 | 修复 | 自动验收 |
| --- | --- | --- |
| Pi 读取、列目录或 Shell 报 isDocumentTool is not defined | 审批扩展是独立 JavaScript 模块，嵌入协议工具列表，避免引用 daemon 进程的词法变量 | 直接加载生成的模块，逐项模拟普通工具和 MCP 工具名称 |
| 审批通过却无法调用文档、待办、回查与定时任务 | 统一识别 Pi 支持的工具，保留实际参数，包括嵌套列表和长文本，计算一致的审批摘要 | 注册工具路由核对、完整参数回读、拒绝路径测试 |
| 能建群但不能解散、转移协调者或删除伙伴 | manage_room 支持 set_coordinator/archive/restore/delete；delete_bot 支持准确 ID 或名称 | SQLite 状态测试，覆盖协调者交接、成员移出、解散、系统伙伴保护和自动审批拒绝 |
| 批量调成员时部分执行 | 修改前校验完整集合、人数及协调者约束；异常部分成功时返回已修改项和撤销回执 | 协调者在批次中时不修改任何成员 |
| 定时任务由对话创建后界面不同步 | 复用界面创建服务，暂停、恢复、删除共用控制函数并发送状态事件；支持单次时间、立即运行、过期校验 | SQLite 调度测试，验证更新事件、单次任务重设时间、活动任务保护 |
| 删除会话或群聊后遗留唤醒、待办、工具回执、目标记录 | 删除所属记录与索引，保留无关定时任务并解除其会话绑定；移出成员或删除伙伴时取消其未执行的唤醒 | 删除测试验证未来回查与待办被清理 |
| 指定模型时静默切换到其他模型 | 模型解析需要有效 ID 或唯一名称；不存在或重名明确返回错误 | 不匹配及重名均不会进入创建伙伴 |
| 新工具只写了 schema 或处理器 | 能力矩阵和 Worker 分发使用 CToolName 完整映射；MCP 工具清单从实际子进程读取并在打包时核验 | TypeScript 类型检查、生成模块测试、MCP tools/list、桌面构建检查 |

## 用户操作

群聊解散和删除伙伴应从主助手个人会话发起，先读取准确目标 ID。永久删除需要单次人工审批，且不会显示虚假的撤销按钮。存在活动目标、绑定会话或协调者引用时，应先结束任务、转移协调者、处理原有会话或选择归档，避免历史数据误删。

## 发布前验收

```powershell
npm.cmd run typecheck
npm.cmd test -w @aster/worker
npm.cmd test -w @aster/web
node --test apps/daemon/src/pi-rpc.test.ts apps/daemon/src/c-tools.test.ts apps/daemon/src/autonomy-fixes.test.ts apps/daemon/src/document-tools.test.ts
npm.cmd run check:file-limits
npm.cmd run build:desktop
```

CI 会执行工作区测试和桌面构建；桌面构建会调用实际打包 MCP 进程验证注册表。模型账号、网络和真实桌面权限仍可能影响端到端执行，自动测试无法保证任何环境下都没有新缺陷。
