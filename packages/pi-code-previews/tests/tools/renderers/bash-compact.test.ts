import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { stripAnsi } from "pi-cosmic-core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { applyPresentationSettings, createToolPresentationHarness, type ToolPresentationHarness } from "../../../testing";
import { createBuiltinPreviewRenderers } from "../../../src/tools/renderers/registration";
import { codemodeRenderers, nativeCall, nativeReceipt, scriptResult } from "../../support/native-codemode";
import { textResult } from "../../support/render";

beforeEach(() => applyPresentationSettings({ toolCallCollapsedStyle: "compact", toolCallBackground: "off", toolCallTiming: true, syntaxHighlighting: false }));
afterEach(() => {
  vi.useRealTimers();
});

const command = "pnpm --filter pi-code-previews exec vitest run";
const draw = (row: ToolPresentationHarness, width = 57) => Fn.pipe(stripAnsi(Arr.join(row.render(width), " ")), Str.replace(/\s+/gu, " "));

function bash() {
  const renderers = createBuiltinPreviewRenderers("bash", { cwd: "/project", selfShell: false, scheduleAnimation: () => undefined, enabledTools: ["bash"] });
  expect.assert(renderers);
  return createToolPresentationHarness(renderers);
}

test("a scoped runner keeps the invocation beside its result and restores the scope on expansion", () => {
  const row = bash();
  const result = textResult("Tests  123 passed (123)");
  row.call({ command });
  row.result(result);
  expect(draw(row)).toContain("vitest run");
  expect(draw(row)).toContain("123 passed");
  expect(draw(row, 180)).toContain(command);
  row.call({ command }, { expanded: true });
  row.result(result, { expanded: true });
  expect(draw(row)).toContain(command);
});

test("a nested command keeps the action even when its arguments also overflow", () => {
  const row = createToolPresentationHarness(codemodeRenderers());
  const full = `${command} tests/tools/renderers/bash-compact.test.ts`;
  const args = { code: "await tools.bash(input)" };
  const result = scriptResult("completed", { calls: [nativeCall({ name: "bash", args: nativeReceipt({ command: full }) })] });
  row.call(args);
  row.result(result);
  expect(draw(row)).toContain("vitest run");
  expect(draw(row, 180)).toContain(full);
  row.call(args, { expanded: true });
  row.result(result, { expanded: true });
  expect(draw(row)).toContain(command);
});

test.each([" | tee log", " && echo done", " 'long argument'", "\nmore"])(
  'does not summarize a complex command ending with "%s" as a simple invocation',
  (suffix) => {
    const row = bash();
    row.call({ command: command + suffix });
    row.result(textResult("done"));
    expect(draw(row, 36)).toContain("--filter");
  },
);

test("a nested receipt with a line break does not promote the next command into the runner", () => {
  const row = createToolPresentationHarness(codemodeRenderers());
  const args = nativeReceipt({ command: "pnpm --filter pi-code-previews\nvitest run" });
  row.call({ code: "await tools.bash(input)" });
  row.result(scriptResult("completed", { calls: [nativeCall({ name: "bash", args })] }));
  expect(draw(row, 36)).not.toContain("vitest");
});

test("a running command with no word break keeps measured elapsed time even before output arrives", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 10_000 });
  const row = bash();
  row.call({ command: `/project/${Fn.pipe("x", Str.repeat(80))}` }, { executionStarted: true });
  expect(draw(row)).not.toMatch(/\b3s\b/u);
  vi.setSystemTime(13_000);
  row.invalidate();
  expect(draw(row)).toMatch(/\b3s\b/u);
});
