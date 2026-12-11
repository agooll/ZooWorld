import { openSync, readSync, closeSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);

// Read the headers only; workerd itself is over 100 MB on Windows.
function checkWindowsExecutable(path) {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  const read = (offset, length) => {
    if (offset + length > size) throw new Error("workerd.exe 文件头不完整");
    const buffer = Buffer.alloc(length);
    if (readSync(fd, buffer, 0, length, offset) !== length) throw new Error("无法读取 workerd.exe");
    return buffer;
  };
  try {
    const dos = read(0, 64);
    if (dos.toString("ascii", 0, 2) !== "MZ") throw new Error("workerd.exe 不是 Windows 可执行文件");
    const offset = dos.readUInt32LE(60);
    const pe = read(offset, 24);
    if (pe.readUInt32LE(0) !== 0x4550 || pe.readUInt16LE(4) !== 0x8664) {
      throw new Error("workerd.exe 的 PE 签名或 x64 架构不正确");
    }
    const sections = read(offset + 24 + pe.readUInt16LE(20), pe.readUInt16LE(6) * 40);
    let required = 0;
    for (let i = 0; i < sections.length; i += 40) {
      required = Math.max(required, sections.readUInt32LE(i + 20) + sections.readUInt32LE(i + 16));
    }
    if (required > size) {
      throw new Error(`workerd.exe 已截断：实际 ${size} 字节，PE 节区至少需要 ${required} 字节。请重新安装同版本运行时。`);
    }
    console.log(`[aster] Windows x64 PE 检查通过（${size} 字节）`);
  } finally {
    closeSync(fd);
  }
}

try {
  const binary = require("workerd").default;
  console.log(`[aster] Node ${process.version} / ${process.platform} ${process.arch}`);
  console.log(`[aster] workerd: ${binary}`);
  if (process.platform === "win32") checkWindowsExecutable(binary);
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`workerd --version 失败（${result.status}）：${result.stderr.trim()}`);
  console.log(`[aster] ${result.stdout.trim()}`);
} catch (error) {
  console.error(`[aster] 运行时检查失败：${error.message}`);
  process.exitCode = 1;
}
