# Zoo World Windows 桌面版

> 最近核对：2026-12-11。基于仓库当前 Electron 主进程、IPC、Miniflare 服务及打包脚本整理。仓库内部仍保留 `Aster` 命名以兼容既有配置。

桌面端和 Web 使用相同的工作区 UI 与控制协议，支持本机隔离状态及远端控制面两种模式。Electron 负责窗口、系统托盘、悬浮窗、密钥存储与本机服务生命周期；Agent 模型和工具由独立 Daemon 执行。

## 安装、启动与打包

源码开发需要 Windows x64、Node.js 24+，安装依赖并运行：

```sh
npm ci
npm run dev:desktop
```

- 修改源码后：`npm run build:desktop`，构建 Web、Worker、Daemon 和健康协议。
- 免安装目录版：`npm run package:desktop`，输出至 `release/win-unpacked/`（具体目录以打包输出为准）。
- 可选 Windows Rust 桌面启动器：`npm run build:launcher`，输出 `dist-desktop/AsterLauncher.exe`；需要 rustc，可通过 `ASTER_RUSTC` 指定编译器。它不同于 `apps/launcher` 的三服务源码开发启动器。

引擎不是只能用 OpenCode。按需求安装、登录或配置对应 ACP CLI，也可以在本机模式使用 Pi RPC 的 API Provider 模型。启动成功不意味着所有引擎均已授权。

## 本地与远端模式

本机 `settings.json` 配置示例：

```json
{ "mode": "local", "workspace": "D:/work" }
```

```json
{ "mode": "remote", "remoteOrigin": "https://agent.example.com", "workspace": "D:/work" }
```

| 项目 | 本地模式 | 远端模式 |
|---|---|---|
| 控制面 | Electron 启动独立 Miniflare 服务 | 连接配置好的云端 HTTPS origin |
| 执行面 | 启动本机 Daemon | 本机 Daemon 连接指定云端 |
| 历史 | 本机独立状态目录 | 使用远端控制面状态 |
| 模型凭据 | 本机密钥存储或环境变量 | 执行机环境变量；远端页面不可写入桌面本机密钥存储 |
| 断线 | 显示本机服务状态及错误 | 显示远端连接错误，不静默回落本地 |

缺少 `mode` 时按 local 兼容旧配置；无效 mode 或 remote origin 会报错。远端来源只允许纯 origin（无账号、路径、查询串、片段），生产使用 HTTPS；仅在明确指定 `ASTER_REMOTE_ALLOW_LOOPBACK_HTTP=1` 时允许精确回环 HTTP 调试。

远端配置的实际连接密钥由 `ASTER_REMOTE_DAEMON_TOKEN` 环境变量提供（至少 32 字符，不写入仓库、URL 或 settings.json）；`ASTER_REMOTE_ORIGIN` 可覆盖配置的远端来源，但不会更改 mode。启动时对 `/api/health` 做协议兼容预检，不代表真实 ACP 工具或审批已通过验收。

## 界面与系统集成

- **工作区**：目录选择、Git 变更、附件、执行详情；云端历史与本机工作目录是两个概念，改变本机目录不等同于切换云端的数据源。
- **系统托盘**：默认可最小化到托盘而继续运行本机服务，托盘可恢复窗口；明确选择「退出 Zoo World」才退出应用。
- **灵动悬浮窗**：本机模式支持开关悬浮胶囊、查看任务状态、快速发起消息或处理审批，可通过托盘或设置访问。
- **开机启动**：桌面偏好包含 `autoStart`，默认关闭，可按需求设置；不等于保证所有后台任务在系统关机后继续执行。
- **移动访问**：「设置 → 本机与设备 → 移动访问」可生成二维码。在本机模式安装 cloudflared 后可启动临时 HTTPS 隧道。默认服务绑定回环地址，仅显示局域网候选地址不自动保证 LAN 可达。
- **任务持续性**：最小化到托盘时可保留进程；真正退出、关机、Daemon 断线时本机执行能力停止。远端状态可独立保留，未知副作用需确认再恢复。
- **软件更新**：正式安装版通过 GitHub Releases 自动检查更新，默认只检测、不自动下载或重启。


## 远程版本更新（Windows x64）

1. 先安装一次正式 NSIS 安装包。源码启动或免安装目录版没有更新配置时不执行自动安装。
2. 客户端启动约 60 秒后及此后每 4 小时查询 `agooll/ZooWorld` 的 GitHub Releases，仅使用稳定版，不允许降级。
3. 从系统通知、托盘「检查软件更新」或「设置 → 本机与设备 → 软件更新」查看版本、手动检查和下载进度。
4. 下载通过 Release 元数据 SHA512 校验后才可重启安装；本地发现正在运行或待审批的任务时拒绝安装，用户确认后还需等执行服务退出。远端桌面使用本机系统菜单更新，远端网页无权触发下载/安装。安装失败时尝试恢复本机服务。
5. 安装保留 `%APPDATA%/Zoo World` 数据目录，仍建议升级前备份重要数据。云端 Worker 和移动端仍需独立部署/更新。

维护者发布流程：修改根 `package.json` 版本并同步 lockfile（如 `npm version patch --no-git-tag-version`），运行 `npm run test:updater` 与 `npm run package:desktop:installer`。发布工作流 `.github/workflows/desktop-release.yml` 在 `vX.Y.Z` 标签 push 时自动构建并发布正式 Release；也可从 GitHub Actions 手动运行，默认只构建 Artifact，主动选择 `publish` 才公开发布。发布必须包含安装程序、`.blockmap` 和 `latest.yml`，不得覆盖旧版 Release 的更新资产。当前安装包未配置 Windows 签名证书，SHA512 验证只校验相对于 HTTPS Release 元数据的完整性，不替代发布者签名；正式面向公众分发前应配置代码签名并进行两个版本之间的真实升级验收。

## 数据与安全

Electron 用户数据目录通常为 Windows 的 `%APPDATA%/Zoo World`。主进程包含旧版 Asterisk/Aster 数据目录兼容迁移；更新应用前仍建议备份自有数据。状态、配置、本机密钥存储、日志与默认工作目录由本机管理，不应加入 GitHub。

本地服务默认以随机端口绑定 `127.0.0.1`，使用独立的用户访问令牌和 Daemon 配对令牌。渲染页关闭 Node integration，启用 context isolation 和 sandbox。Preload 中存在受限的设备状态、目录选择、ACP、偏好、悬浮窗、隧道和密钥 IPC；主进程校验发起窗口、主 frame 与期望 origin，并阻断远端模式的敏感操作。不要把所有 preload 方法都理解为可以在远端任意调用。

## 验证

```sh
npm run typecheck
npm test
npm run build:desktop
```

核心实现参考：

- [主进程](main.mjs)、[本机服务](service.mjs)、[桌面 IPC](preload.cjs)
- [远端配置校验](remote-config.mjs)、[本机 API 密钥存储](api-keys.mjs)
- [桌面构建脚本](../../scripts/build-desktop.mjs)、[Windows 启动器构建](../../scripts/build-desktop-launcher.mjs)

发布前还需在真实 Windows Electron 运行环境核验托盘、开机启动、悬浮窗、远端 HTTPS/WSS、移动访问、真实模型与审批飞轮；不能用 TypeScript 检查替代这些集成验收。
