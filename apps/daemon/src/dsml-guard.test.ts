import assert from "node:assert/strict";
import test from "node:test";
import type { DaemonToCloud } from "../../../packages/protocol/src/index.ts";
import { DsmlStreamSanitizer, TurnDsmlSanitizerRegistry, stripLeakedDsmlText } from "./dsml-guard.ts";

test("DsmlStreamSanitizer intercepts split DSML calls and preserves normal HTML/Markdown", () => {
  const sanitizer = new DsmlStreamSanitizer();
  const sample = [
    "先分析问题：<div>条件 a < b</div>。\n",
    '< | DSML | calls> < | DSML | invoke name="bash"> < | DSML | parameter name="command" string="true">ls -la</ | DSML | parameter> </ | DSML | invoke> </ | DSML | calls>',
    "\n综上建议分三步推进。",
  ].join("");

  const out: Array<{ type: string; delta: string }> = [];
  for (let i = 0; i < sample.length; i += 3) {
    out.push(...sanitizer.push(sample.slice(i, i + 3)));
  }
  const finished = sanitizer.finish();
  out.push(...finished.events);

  const visible = out.filter((e) => e.type === "text.delta").map((e) => e.delta).join("");
  const thought = out.filter((e) => e.type === "thought.delta").map((e) => e.delta).join("");
  assert.equal(visible, "先分析问题：<div>条件 a < b</div>。\n\n综上建议分三步推进。");
  assert.equal(finished.interceptedBlocks, 1);
  assert.match(thought, /已自动屏蔽原始标签/);
});

test("DsmlStreamSanitizer discards unclosed full-width Unicode DSML at EOF", () => {
  const sanitizer = new DsmlStreamSanitizer();
  const events = sanitizer.push('<｜DSML｜function_calls>\n<｜DSML｜invoke name="bash">partial');
  const fin = sanitizer.finish();
  const visible = [...events, ...fin.events].filter((e) => e.type === "text.delta").map((e) => e.delta).join("");
  assert.equal(visible, "");
  assert.equal(fin.interceptedBlocks, 1);
  assert.equal(fin.emittedVisibleChars, 0);
});

test("TurnDsmlSanitizerRegistry converts pure leaked DSML turn into clear failed turn", () => {
  const registry = new TurnDsmlSanitizerRegistry();
  const sent: DaemonToCloud[] = [];
  const rawDsml = '< | DSML | calls> < | DSML | invoke name="bash"> < | DSML | parameter name="command">pwd</ | DSML | parameter> </ | DSML | invoke> </ | DSML | calls>';

  for (let i = 0; i < rawDsml.length; i += 5) {
    registry.filterTurnEvent(
      "t-1",
      { type: "turn.event", turnId: "t-1", event: { type: "text.delta", delta: rawDsml.slice(i, i + 5) } },
      (m) => sent.push(m),
    );
  }
  registry.finalizeTurnEnd(
    { type: "turn.end", turnId: "t-1", status: "completed", promptSubmitted: true, producedOutput: true },
    (m) => sent.push(m),
  );

  const visible = sent
    .filter((m): m is Extract<DaemonToCloud, { type: "turn.event" }> => m.type === "turn.event" && m.event.type === "text.delta")
    .map((m) => (m.event as { delta: string }).delta)
    .join("");
  assert.equal(visible, "");
  const terminal = sent.find((m): m is Extract<DaemonToCloud, { type: "turn.end" }> => m.type === "turn.end");
  assert.ok(terminal);
  assert.equal(terminal.status, "failed");
  assert.equal(terminal.failureClass, "after_accept");
  assert.match(terminal.error ?? "", /原始 DSML 工具标记/);
});

test("stripLeakedDsmlText removes residual DSML markup in static text", () => {
  const cleaned = stripLeakedDsmlText('方案要点：\n<｜DSML｜function_calls><｜DSML｜invoke name="bash"/></｜DSML｜function_calls>');
  assert.equal(cleaned.stripped, true);
  assert.equal(cleaned.text, "方案要点：");
});
