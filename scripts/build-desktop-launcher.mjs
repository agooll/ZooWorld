import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";

if (process.platform !== "win32") {
  throw new Error("The Aster desktop launcher targets Windows.");
}

const output = resolve("dist-desktop/AsterLauncher.exe");
const temporary = resolve(`dist-desktop/AsterLauncher-${process.pid}.exe`);
mkdirSync(dirname(output), { recursive: true });
try {
  const result = spawnSync(process.env.ASTER_RUSTC || "rustc", [
    "--edition=2024", "-C", "opt-level=s", "-C", "strip=symbols",
    "apps/desktop/launcher/main.rs", "-o", temporary,
  ], { stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`rustc failed with exit code ${result.status}`);
  renameSync(temporary, output);
  console.log(`Built ${output}`);
} finally {
  rmSync(temporary, { force: true });
}
