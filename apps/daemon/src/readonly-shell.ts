/**
 * ACP 和 Pi RPC 共用的只读 Shell 命令分类器。
 *
 * 严格白名单：
 * - 仅接受固定格式的 gh 登录检查组合。其他管道、重定向、命令拼接和子命令替换走人工审批；
 * - 仅放行只读查询子命令，出现任何未知标志或写风险即交还人工审批。
 */

export type ShellReadOnlyCheck =
  | { safe: true; rule: string }
  | { safe: false; reason: string };

const MAX_COMMAND_LENGTH = 1000;
const SHELL_META_RE = /[;\r\n|&><`$]/;
const REDIRECT_RE = /(?:^|\s)(?:\d?>>?|<)/;
const SENSITIVE_PATH_RE = /(?:^|[\s"'/\\])(?:\.env(?:\.|$|[\s"'])|\.ssh(?:[\\/]|$)|id_rsa|id_ed25519|credentials|secrets?\.json)/i;
const PARENT_TRAVERSAL_RE = /(?:^|[\s"'/\\])\.\.(?:[\\/]|$|[\s"'])/;
// 只合并 stderr 到 stdout，并限制终端输出行数。这里没有可执行的用户参数。
const GH_AUTH_STATUS_PIPELINE_RE = /^(?:gh[ \t]+--version[ \t]*;[ \t]*)?gh[ \t]+auth[ \t]+status(?:[ \t]+2>&1)?[ \t]*\|[ \t]*Select-Object[ \t]+-First[ \t]+[1-9][0-9]?$/i;
const GH_PR_REFERENCE_RE = /^(?:[1-9][0-9]*|https:\/\/github\.com\/[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+\/pull\/[1-9][0-9]*\/?)$/i;
const GH_PR_VIEW_FLAG_VALUES: ReadonlyMap<string, RegExp> = new Map([
  ["-R", /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i],
  ["--repo", /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i],
  ["--json", /^[a-z][a-z0-9]*(?:,[a-z][a-z0-9]*)*$/i],
]);

const SIMPLE_READONLY_COMMANDS = new Set([
  "ls",
  "dir",
  "pwd",
  "whoami",
  "uname",
  "wc",
  "cat",
  "head",
  "tail",
  "rg",
  "grep",
  "get-childitem",
  "get-content",
  "select-string",
  "tree",
  "stat",
  "file",
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "describe",
]);

const GIT_BRANCH_WRITE_FLAGS = new Set([
  "-d",
  "-D",
  "-m",
  "-M",
  "-f",
  "-c",
  "-C",
  "--delete",
  "--move",
  "--copy",
  "--force",
  "--set-upstream-to",
  "--unset-upstream",
]);

const FIND_UNSAFE_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

function tokenizeCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function classifyReadOnlyShellCommand(command: unknown, verifyAbsolutePath?: (path: string) => boolean): ShellReadOnlyCheck {
  if (typeof command !== "string") {
    return { safe: false, reason: "缺少可执行命令内容，需要人工确认" };
  }
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > MAX_COMMAND_LENGTH) {
    return { safe: false, reason: "命令为空或超过长度上限，需要人工确认" };
  }
  if (GH_AUTH_STATUS_PIPELINE_RE.test(trimmed)) {
    return { safe: true, rule: "gh_auth_status_display" };
  }
  if (SHELL_META_RE.test(trimmed) || REDIRECT_RE.test(trimmed)) {
    return { safe: false, reason: "命令包含管道、重定向、拼接或变量替换符，需要人工确认" };
  }
  if (SENSITIVE_PATH_RE.test(trimmed)) {
    return { safe: false, reason: "命令涉及敏感凭据路径（如 .env / .ssh），需要人工确认" };
  }
  if (PARENT_TRAVERSAL_RE.test(trimmed)) {
    return { safe: false, reason: "命令包含父目录穿越（..），需要人工确认" };
  }

  const tokens = tokenizeCommand(trimmed);
  if (!tokens || tokens.length === 0) {
    return { safe: false, reason: "命令引号未闭合或无法解析，需要人工确认" };
  }

  const head = tokens[0]!.toLowerCase();
  const args = tokens.slice(1);
  const absolutePath = /^(?:[a-z]:[\\/]|[\\/]|~[\\/])/i;
  if (args.some((arg) => {
    const candidate = arg.replace(/^(?:--[a-z-]+=|-[a-z]+:)/i, "");
    return absolutePath.test(candidate) && !verifyAbsolutePath?.(candidate);
  })) {
    return { safe: false, reason: "命令含未验证的绝对路径，需要人工确认" };
  }

  if (head === "gh") {
    if (args.length === 1 && args[0] === "--version") return { safe: true, rule: "gh_version" };
    if (args.length === 2 && args[0] === "auth" && args[1] === "status") {
      return { safe: true, rule: "gh_auth_status" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      const reference = args[2];
      const flags = args.slice(reference && GH_PR_REFERENCE_RE.test(reference) ? 3 : 2);
      const valid = flags.length % 2 === 0 && flags.every((flag, index) =>
        index % 2 !== 0 || GH_PR_VIEW_FLAG_VALUES.get(flag)?.test(flags[index + 1]!) === true);
      if (valid) return { safe: true, rule: "gh_pr_view" };
    }
    return { safe: false, reason: "仅允许已识别的 GitHub CLI 查询免审批" };
  }

  if (head === "git") {
    if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
      return { safe: true, rule: "git_version" };
    }
    if (args.some((arg) => /^(?:-c|-o|--output|--ext-diff|--textconv|--no-index|--recurse-submodules)(?:=|$)/.test(arg))) {
      return { safe: false, reason: "git 命令包含配置覆盖或文件输出参数，需要人工确认" };
    }
    const sub = args[0]?.toLowerCase();
    if (!sub) return { safe: false, reason: "git 缺少子命令，需要人工确认" };
    if (GIT_READONLY_SUBCOMMANDS.has(sub)) {
      return { safe: true, rule: `git_${sub}` };
    }
    if (sub === "tag") {
      const rest = args.slice(1);
      if (rest.length === 0 || rest.every((arg) => arg === "-l" || arg === "--list")) {
        return { safe: true, rule: "git_tag_list" };
      }
      return { safe: false, reason: "git tag 仅列表查询免审，其余操作需要人工确认" };
    }
    if (sub === "branch") {
      const rest = args.slice(1);
      if (
        rest.some((arg) => GIT_BRANCH_WRITE_FLAGS.has(arg))
        || rest.some((arg) => !arg.startsWith("-"))
      ) {
        return { safe: false, reason: "git branch 仅无副作用列表查询免审，变更操作需要人工确认" };
      }
      return { safe: true, rule: "git_branch_list" };
    }
    return { safe: false, reason: `git ${sub} 可能改变仓库状态，需要人工确认` };
  }

  if (SIMPLE_READONLY_COMMANDS.has(head)) {
    const isGrep = head === "rg" || head === "grep" || head === "select-string";
    for (const arg of args) {
      const lower = arg.toLowerCase();
      if (
        lower === "--in-place"
        || /^(?:--pre|--pre-glob|--follow|--config|--hostname-bin|--hyperlink-format)(?:=|$)/.test(lower)
        || (head === "rg" && /^-[^-]*L/.test(arg))
        || /^(?:-follow|-l)$/.test(lower) && head === "get-childitem"
        || lower === "-o"
        || lower === "--output"
        || lower.startsWith("--output=")
        || (!isGrep && lower === "-i")
      ) {
        return { safe: false, reason: "命令包含写入或输出参数，需要人工确认" };
      }
    }
    return { safe: true, rule: `readonly_${head}` };
  }

  if (head === "find") {
    if (args.some((arg) => FIND_UNSAFE_FLAGS.has(arg.toLowerCase()))) {
      return { safe: false, reason: "find 命令包含执行或删除参数，需要人工确认" };
    }
    return { safe: true, rule: "readonly_find" };
  }

  if (head === "node" || head === "npm" || head === "pnpm" || head === "python" || head === "python3") {
    if (args.length === 1 && (args[0] === "--version" || args[0] === "-v" || args[0] === "-V")) {
      return { safe: true, rule: `version_${head}` };
    }
    return { safe: false, reason: `${head} 执行脚本可能产生副作用，需要人工确认` };
  }

  if (head === "tsc" || (head === "npx" && args[0]?.toLowerCase() === "tsc")) {
    const tscArgs = head === "npx" ? args.slice(1) : args;
    const hasNoEmit = tscArgs.includes("--noEmit");
    const hasWatch = tscArgs.some((arg) => arg === "--watch" || arg === "-w");
    if (hasNoEmit && !hasWatch) {
      return { safe: true, rule: "readonly_tsc_noemit" };
    }
    return { safe: false, reason: "tsc 仅 --noEmit 非监听模式免审，需要人工确认" };
  }

  return { safe: false, reason: "该命令可能包含写入、网络或未知副作用，需要人工确认" };
}
