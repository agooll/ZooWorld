import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { checkToolRegistry } from "./check-tool-registry.mjs";
import { brandDesktopRuntime } from "./brand-desktop-runtime.mjs";

const out = resolve("dist-desktop");
await mkdir(out, { recursive: true });
await build({entryPoints:["apps/daemon/src/office-documents.ts"], outfile:out+"/office-reader.mjs", bundle:true, format:"esm",platform:"node"});
await build({ entryPoints: ["apps/worker/src/index.ts"], outfile: `${out}/worker.mjs`, bundle: true, format: "esm", platform: "browser", external: ["cloudflare:workers"] });
await build({ entryPoints: ["apps/daemon/src/index.ts"], outfile: `${out}/daemon.mjs`, bundle: true, format: "esm", platform: "node", target: "node24", external: ["bufferutil", "utf-8-validate"], banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' } });
await cp("apps/web/dist", `${out}/web`, { recursive: true });
// The bundled daemon resolves these standalone stdio programs relative to import.meta.url.
await cp("apps/daemon/src/c-tools", `${out}/c-tools`, { recursive: true });
// 桌面 main 进程需要与 Worker 相同的健康协议合同；复制纯 JS 合同到构建产物。
await cp("packages/protocol/health-contract.mjs", `${out}/protocol-health.mjs`);
// 桌面 main 进程需要与 Worker/Daemon 相同的 API Profile 与指纹契约。
await cp("packages/protocol/api-profile-contract.mjs", `${out}/protocol-api-profile.mjs`);
checkToolRegistry(out+"/c-tools/mcp-server.mjs");
brandDesktopRuntime({ rootDir: process.cwd() });
console.log("Desktop Worker, daemon and web assets prepared.");
