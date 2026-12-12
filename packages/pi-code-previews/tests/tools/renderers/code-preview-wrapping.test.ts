import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { beforeEach, expect, test } from "vitest";
import {
  applyPresentationSettings,
  createToolPresentationHarness,
  expansionOffers,
} from "../../../testing";
import { builtinRenderers, occurrences, stripAnsi, textResult } from "../../support/render";

const limit = 4;
const path = "/project/test.txt";
const source = Fn.pipe("界", Str.repeat(240));
const sourceRows = (rows: readonly string[]) => Arr.filter(rows, Str.includes("界"));
const plain = (rows: readonly string[]) => stripAnsi(Arr.join(rows, ""));

beforeEach(() =>
  applyPresentationSettings({
    toolCallCollapsedStyle: "preview",
    toolCallBackground: "off",
    toolCallTiming: false,
    syntaxHighlighting: false,
    readCollapsedLines: limit,
    writeCollapsedLines: limit,
  }),
);

for (const name of ["read", "write"] as const) {
  const preview = (content: string) => {
    const harness = createToolPresentationHarness(builtinRenderers(name, true)!);
    harness.call(name === "read" ? { path } : { path, content });
    harness.result(
      name === "read"
        ? textResult(content)
        : textResult(`Successfully wrote to ${path}`, { codePreviewBeforeWrite: undefined }),
    );
    return harness;
  };

  test(`${name} budgets wrapped rows at draw width and expands the whole line`, () => {
    const harness = preview(`${source}END`);
    for (const width of [57, 180, 57]) {
      const rows = harness.render(width);
      expect(sourceRows(rows).length).toBeLessThanOrEqual(limit);
      expect(sourceRows(rows).length).toBeGreaterThan(0);
      const clipped = width === 57;
      expect(Fn.pipe(plain(rows), Str.includes("END"))).toBe(!clipped);
      expect(expansionOffers(rows)).toHaveLength(clipped ? 1 : 0);
    }
    harness.call(harness.context.args, { expanded: true });
    const rows = harness.render(57);
    expect(occurrences(plain(rows), "界")).toBe(source.length);
    expect(plain(rows)).toContain("END");
    expect(expansionOffers(rows)).toHaveLength(0);
  });

  test(`${name} shares one budget and omission across wrapped and hidden lines`, () => {
    applyPresentationSettings({ readCollapsedLines: 10, writeCollapsedLines: 10 });
    const line = Fn.pipe("界", Str.repeat(30));
    for (const head of [line, "界"]) {
      const input = Arr.makeBy(20, (i) => `item${i}:${i < 18 ? head : line}`);
      const rows = preview(Arr.join(input, "\n")).render(57);
      expect(sourceRows(rows).length).toBeLessThanOrEqual(10);
      const offers = expansionOffers(rows);
      expect(offers).toHaveLength(1);
      // The omission counts logical lines, not wrapped rows, including any displaced tail lines.
      const hidden = Number(/\d+/u.exec(offers[0] ?? "")?.[0]);
      const rendered = plain(rows);
      expect(occurrences(rendered, "item") + hidden).toBe(input.length);
      if (head === "界") expect(rendered).toContain("item19:");
    }
  });
}

for (const name of ["edit", "write"] as const) {
  test(`${name} keeps a suffix-only change when its diff replaces the requested text`, () => {
    const oldText = `${source}BEFORE`;
    const newText = `${source}AFTER`;
    const args =
      name === "edit" ? { path, edits: [{ oldText, newText }] } : { path, content: newText };
    const result =
      name === "edit"
        ? textResult(`Successfully replaced text in ${path}.`, {
            diff: `-1 ${oldText}\n+1 ${newText}`,
          })
        : textResult(`Successfully wrote to ${path}`, {
            codePreviewBeforeWrite: { kind: "content", content: oldText },
          });
    for (const style of ["preview", "compact"] as const) {
      applyPresentationSettings({ toolCallCollapsedStyle: style });
      const harness = createToolPresentationHarness(builtinRenderers(name, true)!);
      harness.call(args);
      harness.result(result);
      const collapsed = harness.render(57);
      expect(expansionOffers(collapsed)).toHaveLength(1);
      if (name === "write") expect(sourceRows(collapsed).length).toBeLessThanOrEqual(limit);
      harness.call(args, { expanded: true });
      for (const width of [57, 180]) {
        const rows = harness.render(width);
        const text = Fn.pipe(plain(rows), Str.replace(/\s/gu, ""));
        expect(occurrences(text, oldText)).toBe(1);
        expect(occurrences(text, newText)).toBe(1);
        expect(expansionOffers(rows)).toHaveLength(0);
      }
    }
  });
}
