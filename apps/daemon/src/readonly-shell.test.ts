import test from "node:test";
import assert from "node:assert/strict";
import { classifyReadOnlyShellCommand } from "./readonly-shell.ts";

test("放行安全只读命令", () => {
  for (const cmd of [
    "git status",
    "git status --short",
    "git diff --stat",
    "git log -n 5 --oneline",
    "git branch --list",
    "ls -la",
    "dir",
    "rg -n foo src",
    "Get-ChildItem apps/web",
    "Get-Content package.json",
    "find src -name '*.ts'",
    "node --version",
    "tsc --noEmit",
    "npx tsc --noEmit",
  ]) {
    const res = classifyReadOnlyShellCommand(cmd);
    assert.equal(res.safe, true, `预期放行但被拦截：${cmd} (${res.safe ? "" : res.reason})`);
  }
});

test("拦截写操作、拼接、重定向与敏感路径", () => {
  for (const cmd of [
    "rm -rf .",
    "git checkout -f",
    "git status && rm a",
    "git status; whoami",
    "cat .env",
    "cat .env.local",
    "cat a > b",
    "find . -delete",
    "find . -exec rm {} ;",
    "curl https://example.com",
    "git branch -D main",
    "git branch feature-x",
    "ls $(whoami)",
    "cat ../secret.txt",
    "npx tsc --noEmit --watch",
    "",
  ]) {
    const res = classifyReadOnlyShellCommand(cmd);
    assert.equal(res.safe, false, `预期拦截但被放行：${cmd}`);
  }
});

test("只读命令的绝对路径必须由执行端验证", () => {
  const verify = (path: string) => path === "/workspace/src/index.ts";
  assert.equal(classifyReadOnlyShellCommand("cat /workspace/src/index.ts", verify).safe, true);
  assert.equal(classifyReadOnlyShellCommand("cat /workspace/src/index.ts").safe, false);
  assert.equal(classifyReadOnlyShellCommand("Get-Content -LiteralPath:/other/readme", verify).safe, false);
});

test("GitHub CLI 版本、登录状态和 PR 查询可自动放行", () => {
  for (const command of [
    "gh --version",
    "gh auth status",
    "gh pr view",
    "gh pr view 5757",
    "gh pr view https://github.com/example/project/pull/5757",
    "gh pr view 5757 -R example/project --json title,body,files",
    "gh --version; gh auth status 2>&1 | Select-Object -First 5",
    "gh auth status | Select-Object -First 10",
  ]) {
    assert.equal(classifyReadOnlyShellCommand(command).safe, true, command);
  }
});

test("只读 GitHub CLI 查询的组合不接受额外阶段或参数", () => {
  for (const command of [
    "gh auth status --show-token",
    "gh auth token",
    "gh pr view --web",
    "gh pr view https://example.com/example/project/pull/5757",
    "gh pr view 5757 --json title --template expression",
    "gh pr merge 5757",
    "gh --version; gh auth status 2>&1 | Select-Object -First 5 > result.txt",
    "gh auth status | Select-Object -First 5 -Property Name",
    "gh auth status | Select-Object -First 5\ngh pr merge 5757",
  ]) {
    assert.equal(classifyReadOnlyShellCommand(command).safe, false, command);
  }
});
