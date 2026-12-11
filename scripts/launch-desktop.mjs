import { spawn } from "node:child_process";
import { resolveDesktopExecutable } from "./brand-desktop-runtime.mjs";

const executable = resolveDesktopExecutable({ rootDir: process.cwd() });
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(executable, [".", ...process.argv.slice(2)], {
  cwd: process.cwd(),
  env,
  stdio: "inherit",
});

child.on("error", (error) => {
  console.error(`Failed to launch desktop runtime (${executable}): ${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
