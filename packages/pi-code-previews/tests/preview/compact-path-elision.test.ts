import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { test } from "vitest";
import { cutsCleanly, elideSubject } from "../../src/preview/compact-header";

test("path cuts keep as many whole target components as fit, including line ranges and directory markers", () => {
  for (const target of ["compact-header.ts", "compact-header.ts:12-42", "fixtures/"]) {
    const path = `packages/pi-code-previews/src/preview/${target}`;
    for (const tail of [target, `preview/${target}`, `src/preview/${target}`]) {
      const width = visibleWidth(`…/${tail}`);
      const cut = elideSubject(path, width, "path");
      assert.ok(visibleWidth(cut) <= width);
      assert.ok(Fn.pipe(cut, Str.endsWith(tail)));
      assert.ok(cutsCleanly(path, cut, "path"));
    }
    assert.ok(!cutsCleanly(path, elideSubject(path, 6, "path"), "path"));
  }
});

test("a search keeps its pattern before the shortened path", () => {
  const prefix = "src/lib in ";
  const path = `${prefix}packages/pi-code-previews/src/preview/compact-header.ts`;
  const cut = elideSubject(path, visibleWidth(`${prefix}…/preview/compact-header.ts`), "path");
  assert.ok(Fn.pipe(cut, Str.startsWith(prefix)));
  assert.ok(Fn.pipe(cut, Str.endsWith("preview/compact-header.ts")));
});

test("wide characters and joined graphemes stay intact even when the filename itself needs clipping", () => {
  const name = "🌏👩🏽‍💻é資料.ts";
  const path = `src/研究/${name}`;
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const allowed = new Set(Array.from(graphemes.segment(`${path}…`), ({ segment }) => segment));
  for (let width = 0; width <= visibleWidth(path); width++) {
    const cut = elideSubject(path, width, "path");
    assert.ok(visibleWidth(cut) <= width);
    if (width > visibleWidth(name)) assert.ok(Fn.pipe(cut, Str.endsWith(name)));
    if (width > 0 && width < visibleWidth(path)) assert.ok(Fn.pipe(cut, Str.includes("…")));
    for (const { segment } of graphemes.segment(cut)) assert.ok(allowed.has(segment));
  }
});
