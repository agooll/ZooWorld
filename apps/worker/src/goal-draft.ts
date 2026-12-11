import type { GoalDraftResponse, GoalProbeSpec } from "../../../packages/protocol/src/index.ts";

function cleanStepLine(line: string): string {
  return line
    .replace(/^\s*(?:[-*•]|\d+[.)、]|[①-⑩]|\[\s?[x ]?\s?\])\s*/i, "")
    .trim();
}

function inferAccessMode(text: string): "read" | "write" {
  const lower = text.toLowerCase();
  const hasWrite = /(修改|编辑|实现|新增|创建|编写|重构|修复|更新|删除|写入|提交|部署|write|edit|create|implement|fix|refactor|update|delete|build)/i.test(lower);
  if (hasWrite) return "write";
  const hasRead = /(检查|排查|调研|分析|梳理|阅读|审查|查看|统计|inspect|analyze|audit|review|read|check|search|investigate)/i.test(lower);
  return hasRead ? "read" : "write";
}

function extractRelativeFileProbes(prompt: string): GoalProbeSpec[] {
  const seen = new Set<string>();
  const probes: GoalProbeSpec[] = [];
  const pattern = /(?:^|[\s`"'(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|py|md|json|css|html|yml|yaml))(?=$|[\s`"'),.:;])/g;
  for (const match of prompt.matchAll(pattern)) {
    const raw = (match[1] ?? "").trim();
    if (!raw || raw.startsWith("/") || raw.includes("..") || seen.has(raw)) continue;
    seen.add(raw);
    probes.push({
      id: `probe-exists-${probes.length + 1}`,
      kind: "file_exists",
      path: raw,
    });
    if (probes.length >= 3) break;
  }
  return probes;
}

/**
 * Deterministically converts a natural-language goal description or bullet list
 * into an editable multi-step plan draft card without starting execution prematurely.
 */
export function parseGoalDraftFromPrompt(rawPrompt: string): GoalDraftResponse {
  const prompt = rawPrompt.trim().slice(0, 4000);
  const lines = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const firstSentence = (lines[0] ?? prompt)
    .split(/[。！？；;\n]/)[0]
    ?.replace(/^请(?:帮我|协助)?/, "")
    .trim() || "自主目标任务";
  const title = cleanStepLine(firstSentence).slice(0, 48) || "自主目标任务";
  const objective = prompt;
  const acceptance = `完整交付「${title}」，结果清晰可核查，关键改动经过验证且无遗留错误。`.slice(0, 500);

  const normalizedLines = lines.length === 1 && /\d+[.)、]\s*/.test(lines[0]!)
    ? lines[0]!.split(/\s+(?=\d+[.)、]\s*)/).map((part) => part.trim()).filter(Boolean)
    : lines;

  const bulletLines = normalizedLines
    .filter((line) => /^(?:[-*•]|\d+[.)、]|[①-⑩])/.test(line))
    .map(cleanStepLine)
    .filter((line) => line.length >= 2);

  const steps: GoalDraftResponse["steps"] = [];
  if (bulletLines.length >= 2) {
    for (const item of bulletLines.slice(0, 6)) {
      const seq = steps.length + 1;
      const shortTitle = item.split(/[：:。；;，,]/)[0]?.trim().slice(0, 36) || `步骤 ${seq}`;
      steps.push({
        title: shortTitle,
        instruction: item,
        acceptance: `完成并确认：${shortTitle}`,
        accessMode: inferAccessMode(item),
        dependsOnSeqs: seq > 1 ? [seq - 1] : [],
      });
    }
  } else {
    steps.push(
      {
        title: "梳理现状与定位范围",
        instruction: `只读分析与「${title}」相关的现有文件、约束与依赖边界，列出改动点与风险。`,
        acceptance: "产出清晰的现状盘点与待改文件清单",
        accessMode: "read",
        dependsOnSeqs: [],
      },
      {
        title: `实施核心改动：${title.slice(0, 26)}`,
        instruction: `基于上一步分析，按目标要求完成具体实现：${prompt}`,
        acceptance: "核心需求与相关改动已准确落地",
        accessMode: "write",
        dependsOnSeqs: [1],
      },
      {
        title: "检查验证与整理交付",
        instruction: "对改动运行必要检查或回归验证，确认无破坏后总结交付文件与结果。",
        acceptance: "检查通过并输出明确交付结论",
        accessMode: "write",
        dependsOnSeqs: [2],
      },
    );
  }

  return {
    title,
    objective,
    acceptance,
    steps,
    probes: extractRelativeFileProbes(prompt),
  };
}
