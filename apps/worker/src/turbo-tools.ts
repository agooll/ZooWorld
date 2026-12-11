import type { ApprovalDescriptor } from "../../../packages/protocol/src/index.ts";

const editableFile = /\.(?:c|cc|cpp|cs|css|csv|go|h|hpp|html|java|js|jsx|kt|md|mdx|mjs|py|rs|scss|sql|svelte|ts|tsx|txt|vue)$/i;
const protectedName = /^(?:agents\.md|claude\.md|gemini\.md|conftest\.py|setup\.py|sitecustomize\.py|usercustomize\.py|[^/]+\.config\.[^/]+)$/i;

function normalizePath(value: string, windows: boolean): string {
  return (windows ? value.replace(/\\/g, "/").toLowerCase() : value).replace(/\/{2,}/g, "/").replace(/\/$/, "");
}

function workspaceTarget(
  descriptor: ApprovalDescriptor | undefined,
  workspace: string,
  daemonWorkspace: string,
  threadCwd?: string,
): string[] | undefined {
  if (!descriptor?.verified || !descriptor.path || !descriptor.pathKey || (descriptor.paths?.length ?? 0) !== 0
    || !descriptor.pathPlatform || !workspace || !daemonWorkspace) return undefined;

  const windows = descriptor.pathPlatform === "win32";
  const daemonRoot = normalizePath(daemonWorkspace, windows);
  const root = normalizePath(workspace, windows);
  const requested = threadCwd ? normalizePath(threadCwd, windows) : "";
  const expected = requested.startsWith("/") || /^[a-z]:\//i.test(requested)
    ? requested : [daemonRoot, requested].filter(Boolean).join("/");
  if (!root || root !== expected || (root !== daemonRoot && !root.startsWith(`${daemonRoot}/`))) return undefined;
  const target = normalizePath(descriptor.path, windows);
  if (target !== normalizePath(descriptor.pathKey, windows) || (target !== root && !target.startsWith(`${root}/`))) return undefined;
  const segments = target === daemonRoot ? [] : target.slice(daemonRoot.length + 1).split("/");
  return segments.every((segment) => segment && segment.toLowerCase() !== "node_modules" && !segment.startsWith(".") && !/[:~\\\x00-\x1f]/.test(segment))
    ? segments : undefined;
}

export function isTurboWorkspaceEdit(descriptor: ApprovalDescriptor | undefined, workspace: string, daemonWorkspace: string, threadCwd?: string): boolean {
  if (descriptor?.kind !== "edit" || !/^(edit|write)$/i.test(descriptor.engineKind)) return false;
  const segments = workspaceTarget(descriptor, workspace, daemonWorkspace, threadCwd);
  if (!segments) return false;
  const filename = segments.at(-1) ?? "";
  return editableFile.test(filename) && !protectedName.test(filename);
}

export function isTurboWorkspaceSearch(descriptor: ApprovalDescriptor | undefined, workspace: string, daemonWorkspace: string, threadCwd?: string): boolean {
  return descriptor?.kind === "glob"
    && /^(glob|grep|search)$/i.test(descriptor.engineKind)
    && Boolean(workspaceTarget(descriptor, workspace, daemonWorkspace, threadCwd));
}
