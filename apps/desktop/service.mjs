import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.env.ASTER_BUNDLE_DIR;
if (!root || !process.env.ASTER_DATA_DIR) throw new Error("Missing desktop runtime directories");
const config = convertV4MiniflareOptions({
  host: "127.0.0.1", port: 0,
  name: "aster-desktop", modules: true,
  script: await readFile(join(root, "worker.mjs"), "utf8"),
  compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"],
  bindings: {
    ALLOW_LOCAL_DEV: "false", USER_TOKEN: process.env.ASTER_USER_TOKEN,
    DAEMON_TOKEN: process.env.DAEMON_TOKEN, ROUTINE_ALLOWED_ORIGINS: process.env.ROUTINE_ALLOWED_ORIGINS ?? "",
    DEFAULT_APPROVAL_MODE: process.env.ASTER_DEFAULT_APPROVAL_MODE ?? "full",
  },
  durableObjects: { PERSONAL_AGENT: { className: "PersonalAgentDO", useSQLite: true } },
  assets: { directory: join(root, "web"), binding: "ASSETS", run_worker_first: ["/api/*"], routerConfig: { has_user_worker: true }, assetConfig: { not_found_handling: "single-page-application" } },
});
config.resourcePersistencePath = process.env.ASTER_STATE_DIR ?? join(process.env.ASTER_DATA_DIR, "state");
config.enableDevRegistry = false;
const runtime = new Miniflare(config);
const address = await runtime.ready;
process.parentPort?.postMessage({ type: "ready", origin: address.origin });
process.parentPort?.on("message", async ({ data }) => {
  if (data?.type === "shutdown") { await runtime.dispose(); process.exit(0); }
});
