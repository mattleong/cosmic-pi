import assert from "node:assert/strict";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { plainTheme } from "pi-cosmic-core/testing";
import { test } from "vitest";
import { expandedFields } from "../../src/preview/expanded-body";
import { expandedSection } from "../../src/preview/expanded-section";

test("a multi-line command retains blank lines, indentation and quoted spaces", () => {
  const source = ["cat <<'END'", "", "    first    line", "END"];
  const body = expandedFields(plainTheme, [{ label: "Command", lines: source }]);
  for (const width of [57, 180]) {
    const command = Arr.join(body.render(width), "\n");
    assert.match(command, /( +)cat <<'END'\n\n\1    first    line\n\1END/u);
  }
});

test("a section follows its content when a retained child starts or stops drawing", () => {
  let lines: string[] = [];
  const section = expandedSection(plainTheme, "Diff", { render: () => lines, invalidate() {} });
  assert.deepEqual(section.render(57), []);
  lines = ["retained evidence"];
  assert.ok(Arr.some(section.render(57), Str.includes("retained evidence")));
  lines = [];
  assert.deepEqual(section.render(57), []);
});
