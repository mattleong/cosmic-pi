import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { expect, test } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { applyPresentationSettings, createToolPresentationHarness, renderContextFixture, withPresentationSettings } from "../../testing";
import { codemodeRenderers, nativeCall, nativeReceipt, scriptResult, settledSummary } from "../support/native-codemode";
import { nativeCodemodeSummary } from "../../src/tools/native-codemode-summary";
import { stripAnsi } from "../support/render";

const read = (id: string) => nativeCall({ id, args: `{"path":"/project/long-directory/another-directory/${id}.ts"}`, durationMs: 8 });
const search = (id: string) => nativeCall({ id, name: "grep", args: `{"pattern":"${id}","path":"src"}` });
const result = (calls: readonly unknown[]) => scriptResult("completed", { calls }, { type: "text", text: "retained output" });

for (const style of ["compact", "preview"] as const) {
  test(`${style} keeps parallel reads folded as they finish`, () => {
    withPresentationSettings({ toolCallCollapsedStyle: style, syntaxHighlighting: false }, () => {
      const h = createToolPresentationHarness(codemodeRenderers());
      const summarize = nativeCodemodeSummary("/project");
      const args = { code: "return data" };
      const reads = ["alpha", "beta", "gamma", "delta", "epsilon"].map(read);
      h.call(args, { executionStarted: true });
      for (const finished of [0, 2, 5]) {
        const calls = reads.map((call, index) => (index < finished ? call : { ...call, status: "running" }));
        const update = { content: [], details: { calls } };
        const summary = summarize({ phase: "running", args, result: update, context: renderContextFixture({ executionStarted: true }) });
        expect(summary?.children?.entries.map((entry) => entry.status)).toEqual([finished < reads.length ? "running" : "returned"]);
        h.result(update, { isPartial: true, expanded: false });
        const collapsed = stripAnsi(h.render(180).join("\n"));
        expect(collapsed).toMatch(/\b5\b/u);
        expect(collapsed).not.toContain(".ts");
        h.call(args, { expanded: true });
        const expanded = stripAnsi(h.render(180).join("\n"));
        for (const { id } of reads) expect(expanded).toContain(`${id}.ts`);
      }
    });
  });

  test(`${style} folds adjacent inspections and restores every target on expansion`, () => {
    const restore = applyPresentationSettings({ toolCallCollapsedStyle: style, syntaxHighlighting: false });
    try {
      const h = createToolPresentationHarness(codemodeRenderers());
      const args = { code: "return data" };
      const value = result([read("alpha"), read("beta"), search("oneQuery"), search("twoQuery"), read("single")]);
      const before = structuredClone(value);
      for (const expanded of [false, true, false]) {
        h.call(args, { expanded });
        h.result(value, { expanded });
        for (const width of [57, 180]) {
          const rows = h.render(width);
          expect(Arr.every(rows, (row) => visibleWidth(row) <= width)).toBe(true);
          const text = Fn.pipe(Arr.join(rows, ""), stripAnsi, Str.replace(/[\s│]/gu, ""));
          for (const target of ["alpha.ts", "beta.ts", "oneQuery", "twoQuery", "retainedoutput"]) expect(Fn.pipe(text, Str.includes(target))).toBe(expanded);
          expect(text).toContain("single.ts");
          if (expanded) expect(text).toContain("long-directory/another-directory/alpha.ts");
          else {
            expect(Arr.filter(rows, (row) => /\b2\b/u.test(stripAnsi(row)))).toHaveLength(2);
            expect(text).toContain("src");
          }
        }
      }
      expect(value).toEqual(before);
    } finally {
      restore();
    }
  });
}

test("folds identify a shared read directory or explicit search scope independent of ranges and patterns", () => {
  const calls = [
    nativeCall({ id: "a", args: nativeReceipt({ path: "/project/src/lib/a.ts", offset: 4 }) }),
    nativeCall({ id: "b", args: nativeReceipt({ file_path: "./src/lib/b.ts" }) }),
    ...Arr.flatMap(["grep", "find"], (name) => [
      nativeCall({ id: `${name}1`, name, args: nativeReceipt({ pattern: "foo in docs", path: "src/" }) }),
      nativeCall({ id: `${name}2`, name, args: nativeReceipt({ pattern: "bar", path: "/project/src" }) }),
    ]),
  ];
  const entries = settledSummary(result(calls))?.children?.entries ?? [];
  expect(entries).toHaveLength(3);
  expect(entries[0]?.subject).toContain("src/lib");
  for (const entry of Arr.drop(entries, 1)) expect(entry.subject).toContain("src");
});

test("a fold stays count-only without an unambiguous, meaningful scope for every receipt", () => {
  const ambiguous = nativeCall({ id: "other", args: nativeReceipt({ path: "src/b", file_path: "lib/b" }) });
  const first = nativeCall({ id: "first", args: nativeReceipt({ path: "src/a" }) });
  expect(settledSummary(result([first, ambiguous]))?.children?.entries[0]?.subject).toBeFalsy();
  for (const [name, a, b] of [
    ["read", "src/a", "src-other/b"],
    ["read", "a", "b"],
    ["read", "/project/a", "/project/b"],
    ["read", "src/a", `src/${Fn.pipe("x", Str.repeat(210))}`],
    ["grep", "src", ""],
    ["grep", "src", "src/../src"],
    ["grep", "src/token=private", "src/token=private"],
    ["find", ".", "."],
    ["ls", "src", "src"],
  ] as const) {
    const calls = Arr.map([a, b], (path, i) => nativeCall({ name, id: String(i), args: nativeReceipt({ path }) }));
    const entries = settledSummary(result(calls))?.children?.entries ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]?.subject).toBeFalsy();
  }
});

test("grouping never crosses a non-routine call or a missing ledger record", () => {
  for (const middle of [
    { ...read("failed"), status: "error", error: "missing" },
    { ...read("active"), status: "running" },
    { ...read("stopped"), status: "cancelled" },
    { ...read("slow"), durationMs: 2200 },
    { ...read("charged"), cost: 0.1 },
    search("different"),
    null,
  ]) {
    const summary = settledSummary(result([read("first"), middle, read("last")]));
    const entries = summary?.children?.entries ?? [];
    expect(entries[0]?.subject).toContain("first.ts");
    expect(entries.at(-1)?.subject).toContain("last.ts");
    expect(entries).toHaveLength(middle === null ? 2 : 3);
  }
});
