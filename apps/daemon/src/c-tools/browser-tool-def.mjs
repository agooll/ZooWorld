export const BROWSER_CONTROL_TOOL_DEF = {
  name: "browser_control",
  description: "Run one controlled Chromium browser action (navigate, snapshot, click, fill, scroll, press_key, hover, wait_for, back, extract, screenshot, close). Prefer interactive @e1..@eN refs or (x,y) coordinates returned in `elements` rather than fragile CSS selectors. Never bypass login/MFA/CAPTCHA; the runtime pauses for user takeover automatically.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["navigate", "snapshot", "click", "fill", "scroll", "press_key", "hover", "wait_for", "back", "extract", "screenshot", "close"] },
      url: { type: "string", maxLength: 2048 },
      ref: { type: "string", maxLength: 32, description: "Interactive element ref from snapshot/elements, e.g. @e1" },
      selector: { type: "string", maxLength: 400 },
      x: { type: "number", minimum: 0, maximum: 4096 },
      y: { type: "number", minimum: 0, maximum: 4096 },
      value: { type: "string", maxLength: 4000 },
      deltaY: { type: "number", minimum: -4000, maximum: 4000 },
      key: { type: "string", maxLength: 32, description: "Key name e.g. Enter, Escape, Tab, ArrowDown" },
      ms: { type: "integer", minimum: 100, maximum: 10000 },
      maxChars: { type: "integer", minimum: 100, maximum: 8000 },
    },
    required: ["action"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
};
