import { beforeEach, expect, test } from "vitest";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { applyPresentationSettings, createToolPresentationHarness, renderContextFixture, withPresentationSettings } from "../../../testing";
import { bashPreviewRenderers } from "../../../src/tools/renderers/bash";
import { builtinRenderers, occurrences, plainTheme, renderComponent, stripAnsi, textResult } from "../../support/render";

beforeEach(() => applyPresentationSettings({ toolCallCollapsedStyle: "preview", bashResultPreview: true }));

const lines = (count: number) => Arr.map(Arr.range(1, count), (index) => `✓ tests/suite-${index}.test.ts`);

const rendered = (output: string, isPartial: boolean) =>
  Arr.map(
    Str.split(
      stripAnsi(
        renderComponent(
          bashPreviewRenderers().renderResult(
            textResult(output),
            { expanded: false, isPartial },
            plainTheme,
            renderContextFixture({ args: { command: "pnpm test" }, state: {}, isPartial }),
          ),
        ),
      ),
      "\n",
    ),
    Str.trim,
  );

const streamed = (output: string) => rendered(output, true);

for (const style of ["compact", "preview"] as const) {
  test(`${style} expands live bash output across updates, including when the summary falls back`, () => {
    withPresentationSettings({ toolCallCollapsedStyle: style, syntaxHighlighting: false }, () => {
      const renderers = builtinRenderers("bash");
      expect.assert(renderers);
      const row = createToolPresentationHarness(renderers);
      const args = { command: "pnpm test" };
      const draw = () => stripAnsi(row.render(80).join("\n"));
      const update = (count: number) => row.result({ content: lines(count).map((text) => ({ type: "text", text })), details: {} }, { isPartial: true });
      row.call(args, { executionStarted: true });
      update(12);
      expect(draw()).not.toContain("suite-1.test.ts");
      row.call(args, { expanded: true });
      expect(draw()).toContain("suite-1.test.ts");
      // The last snapshot is large enough to bypass the normal summary.
      for (const count of [16, 150]) {
        update(count);
        const shown = draw();
        for (const line of lines(count)) expect(occurrences(shown, line), line).toBe(1);
      }
      row.call(args, { expanded: false });
      const collapsed = draw();
      expect(collapsed).not.toContain("suite-1.test.ts");
      expect(collapsed.includes("suite-150.test.ts")).toBe(style === "preview");
      row.result(textResult("final report"), { expanded: true });
      expect(draw()).toContain("final report");
      expect(draw()).not.toContain("suite-150.test.ts");
    });
  });
}

test("hidden previews still expand live output without interpreting a printed line as a final notice", () => {
  withPresentationSettings({ bashResultPreview: false }, () => {
    const renderers = builtinRenderers("bash");
    expect.assert(renderers);
    const row = createToolPresentationHarness(renderers);
    const args = { command: "pnpm test" };
    const printed = "[Showing sample records. Full output: example.txt]";
    row.call(args, { executionStarted: true });
    row.result(textResult(`sample\n\n${printed}`), { isPartial: true });
    expect(stripAnsi(row.render(80).join("\n"))).not.toContain("example.txt");
    row.call(args, { expanded: true });
    expect(stripAnsi(row.render(80).join("\n"))).toContain(printed);
  });
});

test("a running bash call shows its latest output and names the earlier lines it hides", () => {
  const rows = streamed(Arr.join(lines(12), "\n"));
  expect(rows).toContain("✓ tests/suite-12.test.ts");
  expect(rows).not.toContain("✓ tests/suite-1.test.ts");
  const affordance = Arr.filter(rows, (row) => Fn.pipe(row, Str.startsWith("▸ ")));
  expect(affordance).toHaveLength(1);
  expect(affordance[0]).toMatch(/\b7\b/u);
  // The earlier lines are named where they would be: before the tail, not after it.
  expect(rows.indexOf(affordance[0] ?? "")).toBeLessThan(rows.indexOf("✓ tests/suite-8.test.ts"));
});

test("settled bash output longer than its preview names the hidden lines once, where they are hidden", () => {
  const rows = rendered(Arr.join(lines(14), "\n"), false);
  const standIns = Arr.filter(rows, (row) => Fn.pipe(row, Str.startsWith("▸ ")) || Fn.pipe(row, Str.includes("hidden")));
  expect(standIns).toHaveLength(1);
  expect(standIns[0]).toMatch(/\b7\b/u);
  const at = rows.indexOf(standIns[0] ?? "");
  expect(at).toBeGreaterThan(rows.indexOf("✓ tests/suite-1.test.ts"));
  expect(at).toBeLessThan(rows.indexOf("✓ tests/suite-14.test.ts"));
});

test("a running bash call whose output fits shows all of it without an affordance", () => {
  const rows = streamed(Arr.join(lines(3), "\n"));
  expect(rows).toContain("✓ tests/suite-1.test.ts");
  expect(Arr.filter(rows, (row) => Fn.pipe(row, Str.startsWith("▸ ")))).toHaveLength(0);
});
