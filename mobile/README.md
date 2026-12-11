# Zoo World 移动客户端（PWA 与 Android）

> 最近核对：2026-12-11。移动端共用 Web 工作区；Capacitor 是加载远端 Zoo World 页面、便于安装的独立 Android 外壳，并不是手机上独立运行完整模型与工具的 Daemon。

## 方式一：PWA（Android / iOS）

1. 在电脑或 Web 工作区打开「设置 → 本机与设备 → 移动访问」，填写自己的 HTTPS origin，生成二维码。
2. 若使用桌面本机模式，可在安装 `cloudflared` 后开启临时公网 HTTPS 地址。局域网 IP 可生成二维码，但默认开发服务/桌面服务监听回环地址；只有服务实际可从局域网访问时才使用 LAN HTTP。
3. 手机扫码进入并完成访问口令登录。
4. Android Chrome/Edge：按浏览器的「安装应用 / 添加到主屏幕」入口，或使用设置页中可用的一键安装按钮。iOS Safari：分享 → 添加到主屏幕。

PWA 的安装能力由浏览器及安全上下文决定，通常需要 HTTPS。它访问的是同一控制面状态；需要本机文件或命令的操作仍要保持目标 Daemon 在线。

## 方式二：Android APK（Capacitor）

`mobile/` 是独立的 npm 项目，使用 Capacitor 6；`www/index.html` 提供连接地址输入、健康检查与最近地址记忆，并跳转到实际 Zoo World Web 页面。

### GitHub Actions 手动构建

仓库发布后通过「Actions → Build Android APK → Run workflow」启动 [Android 构建工作流](../.github/workflows/android-apk.yml)。工作流安装 Node.js 24 与 JDK 17，生成 Android 工程并同步 Web 外壳，执行 `assembleDebug`。成功后下载名为 `zoo-world-android-debug` 的 Artifact，解压得到 `app-debug.apk`。

此为 Debug APK，不是已签名上架的正式应用；构建成功也不能代替真机网络、登录和运行验证。

### 本地构建

准备 Node.js、JDK 17 和符合 Capacitor Android 工程要求的 Android SDK。首次生成：

```sh
cd mobile
npm ci
npm run android:init
npm run android:sync
npm run android:open
```

如已存在 `android/`，跳过 `android:init`。也可进入 `mobile/android` 后直接执行 Windows 的 `gradlew.bat assembleDebug` 或 macOS/Linux 的 `./gradlew assembleDebug`。输出：`mobile/android/app/build/outputs/apk/debug/app-debug.apk`。生成目录与 APK 不进入源码仓库。

## 连接与排障

- 输入自己有权限访问的地址，例如 `https://agent.example.com`，不要把密钥放在地址中。外壳允许公网 HTTPS、私网 HTTP 的 origin；私网 HTTP 仅用于受信局域网测试。
- 外壳先请求 `/api/health`，然后打开对应服务；真正登录、会话、审批、工具执行都由该服务完成。
- 临时隧道可能变化，重新连接时更新地址；稳定部署建议使用自己的 HTTPS 域名。
- 具备远端控制面但本机 Daemon 离线时，无法新执行需要本机模型/工具的任务。不要将离线状态误当作任务失败或成功。
- Android 配置允许 WebView 导航到用户指定来源并开启 cleartext，因此发布给其他用户前需要进一步核对导航白名单、外部跳转、网络权限和签名策略。本仓库当前不声明已完成正式商店发布审计。

返回 [项目主页](../README.md) · [桌面版说明](../apps/desktop/README.md)
