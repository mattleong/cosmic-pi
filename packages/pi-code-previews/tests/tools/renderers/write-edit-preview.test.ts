import assert from "node:assert/strict";
import { initTheme, type AgentToolResult, type ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, beforeAll, test } from "vitest";
import { macrotask } from "pi-cosmic-core/testing";
import { hostToolRow } from "../../../testing";
import { defaultCodePreviewSettings } from "../../../src/config/defaults";
import type { CodePreviewSettings } from "../../../src/config/schema";
import { setCodePreviewSettings } from "../../../src/config/state";
import { ALL_CODE_PREVIEW_TOOLS } from "../../../src/tools/names";
import { builtinRenderers, stripAnsi } from "../../support/render";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Option from "effect/Option";

beforeAll(() => initTheme("dark", false));
afterEach(() => setCodePreviewSettings(defaultCodePreviewSettings));

type RowArguments =
  | { readonly path: string; readonly content: string }
  | { readonly path: string; readonly edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }> };

function liveRow(name: "write" | "edit", args: RowArguments, settings: Partial<CodePreviewSettings> = {}) {
  setCodePreviewSettings({
    ...defaultCodePreviewSettings,
    syntaxHighlighting: false,
    toolCallTiming: false,
    toolCallCollapsedStyle: "preview",
    tools: [...ALL_CODE_PREVIEW_TOOLS],
    ...settings,
  });
  const renderers = builtinRenderers(name);
  const row = hostToolRow(name, args, renderers, { id: `${name}-call` });
  row.setArgsComplete();
  return row;
}

const text = (row: ToolExecutionComponent) => stripAnsi(Arr.join(row.render(120), "\n"));
const count = (value: string, pattern: RegExp) => Option.getOrUndefined(Fn.pipe(value, Str.match(pattern)))?.length ?? 0;

const result = <Details>(output: string, details: Details, isError = false): AgentToolResult<Details> & { isError: boolean } => ({
  content: [{ type: "text", text: output }],
  details,
  isError,
});

const before = `${Arr.join(
  Array.from({ length: 20 }, (_, index) => `line ${index}`),
  "\n",
)}\n`;
const content = Fn.pipe(before, Str.replace("line 10\n", "LINE 10\n"));
const overwrite = result("Successfully wrote to a.txt", { codePreviewBeforeWrite: { kind: "content", content: before } });

test("a finished write shows its diff once, and its content when no diff is shown", () => {
  const row = liveRow("write", { path: "/project/a.txt", content });
  assert.match(text(row), /line 0\b/u);
  row.markExecutionStarted();
  assert.match(text(row), /line 0\b/u);
  row.updateResult(overwrite);
  const settled = text(row);
  assert.equal(count(settled, /LINE 10/gu), 1);
  assert.doesNotMatch(settled, /line 0\b/u);
  row.setExpanded(true);
  assert.match(text(row), /line 0\b/u);

  for (const withoutDiff of [
    result("EACCES: permission denied, open '/project/a.txt'", undefined, true),
    result("Successfully wrote to a.txt", {}),
    result("Successfully wrote to a.txt", { codePreviewBeforeWrite: undefined }),
  ]) {
    const other = liveRow("write", { path: "/project/a.txt", content });
    other.markExecutionStarted();
    other.updateResult(withoutDiff);
    assert.match(text(other), /line 0\b/u);
  }
});

test("a collapsed edit counts folded context and expansion restores each retained line", () => {
  const edits = [
    { oldText: "before", newText: "after" },
    { oldText: "past", newText: "present" },
  ];
  const context = Arr.makeBy(8, (index) => ` ${index + 2} context-${index}`);
  const diff = Arr.join(["-1 before", "+1 after", ...context, "-10 past", "+10 present"], "\n");
  const render = (editCollapsedLines: CodePreviewSettings["editCollapsedLines"]) => {
    const row = liveRow("edit", { path: "/project/a.txt", edits }, { editCollapsedLines, editDiffPreview: true });
    row.markExecutionStarted();
    row.updateResult(result("Applied", { diff }));
    return row;
  };
  const row = render(60);
  const collapsed = text(row);
  for (const { oldText, newText } of edits) {
    assert.ok(Fn.pipe(collapsed, Str.includes(oldText)));
    assert.ok(Fn.pipe(collapsed, Str.includes(newText)));
  }
  const hidden = context.length - count(collapsed, /context-\d/gu);
  assert.ok(hidden > 0);
  assert.equal(Number(/(\d+) unchanged/u.exec(collapsed)?.[1]), hidden);
  row.setExpanded(true);
  for (const full of [text(row), text(render("all"))]) {
    for (const index of context.keys()) assert.ok(Fn.pipe(full, Str.includes(`context-${index}`)));
  }
});

test("a replayed diff-skip reason cannot write terminal control sequences", () => {
  const row = liveRow("write", { path: "/project/a.txt", content: "next" });
  row.updateResult(
    result("Successfully wrote to a.txt", {
      codePreviewBeforeWrite: {
        kind: "skipped",
        reason: "previous file too large\u001b]0;title\u0007",
        byteLength: 300_000,
        maxBytes: 200_000,
        sizeExceeded: true,
      },
    }),
  );
  for (const expanded of [false, true]) {
    row.setExpanded(expanded);
    assert.equal(Fn.pipe(Arr.join(row.render(120), "\n"), Str.includes("\u001b]0;title")), false);
  }
});

test("NUL-containing edits cannot reuse a different proposal", () => {
  const first = { path: "/project/a.ts", edits: [{ oldText: "a\0b", newText: "c" }] };
  const next = { ...first, edits: [{ oldText: "a", newText: "b\0c" }] };
  const row = liveRow("edit", first);
  const obsolete = text(row);
  row.updateArgs(next);
  row.setArgsComplete();
  const updated = text(row);
  assert.notEqual(updated, obsolete);
  assert.equal(updated, text(liveRow("edit", next)));
  row.setExpanded(true);
  const fresh = liveRow("edit", next);
  fresh.setExpanded(true);
  assert.equal(text(row), text(fresh));
});

it.effect.each([
  { name: "edit", argsAt: (size: number): RowArguments => ({ path: "/project/a.ts", edits: [{ oldText: "a", newText: Fn.pipe("b", Str.repeat(size)) }] }) },
  { name: "write", argsAt: (size: number): RowArguments => ({ path: "/project/a.ts", content: Fn.pipe("c", Str.repeat(size)) }) },
] as const)("a $name row releases the render contexts of replaced arguments", ({ name, argsAt }) =>
  Effect.gen(function* () {
    const collectGarbage = globalThis.gc;
    assert.ok(collectGarbage, "vitest.config.ts starts test workers with --expose-gc");
    let first: RowArguments | undefined = argsAt(1);
    const released = new WeakRef(first);
    const row = liveRow(name, first);
    first = undefined;
    for (let size = 2; size <= 20; size++) {
      row.updateArgs(argsAt(size));
      row.render(120);
    }
    yield* macrotask;
    collectGarbage();
    assert.equal(released.deref(), undefined);
    assert.match(text(row), /a\.ts/u);
  }),
);
