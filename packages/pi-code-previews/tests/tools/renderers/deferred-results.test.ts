import assert from "node:assert/strict";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { afterEach, beforeEach, test } from "vitest";
import { applyPresentationSettings, createToolPresentationHarness } from "../../../testing";
import {
  clearCodePreviewSessionCapability,
  installCodePreviewSessionCapability,
} from "../../../src/application/capability";
import { builtinRenderers, textResult } from "../../support/render";
import { inertCapability } from "../../support/renderer-host";

let queued: Array<() => void> = [];

beforeEach(() => {
  queued = [];
  applyPresentationSettings({ toolCallTiming: false, toolCallCollapsedStyle: "preview" });
  installCodePreviewSessionCapability(
    inertCapability({
      defer: (task) => {
        queued.push(task);
        return () => {
          queued = Arr.filter(queued, (entry) => entry !== task);
        };
      },
    }),
  );
});
afterEach(() => clearCodePreviewSessionCapability());

const lines = (line: (index: number) => string) =>
  Arr.join(
    Array.from({ length: 1_000 }, (_, index) => line(index)),
    "\n",
  );

for (const { name, args, output, last } of [
  {
    name: "read",
    args: { path: "/project/a.txt" },
    output: lines((index) => `line ${index}`),
    last: "line 999",
  },
  {
    name: "grep",
    args: { pattern: "match", path: "/project" },
    output: lines((index) => `a.txt:${index + 1}: match ${index}`),
    last: "match 999",
  },
] as const)
  test(`a large expanded ${name} result draws after deferred work while its collapsed preview draws at once`, () => {
    const renderers = builtinRenderers(name);
    assert.ok(renderers);
    const harness = createToolPresentationHarness(renderers);
    const text = () => Arr.join(harness.render(120), "\n");
    harness.call(args);
    harness.result(textResult(output));
    assert.match(text(), /\b0\b/u);
    assert.equal(queued.length, 0);

    harness.result(textResult(output), { expanded: true });
    assert.equal(Fn.pipe(text(), Str.includes(last)), false);
    for (const task of queued.splice(0)) task();
    assert.ok(Fn.pipe(text(), Str.includes(last)));
  });

const path = "/project/a.txt";
const previous = lines((index) => `original value ${index}`);
const content = Fn.pipe(previous, Str.replace("original value 999", "replacement"));
for (const style of ["preview", "compact"] as const)
  for (const { name, args, result } of [
    {
      name: "edit",
      args: { path, edits: [{ oldText: "original value 999", newText: "replacement" }] },
      result: textResult("Successfully replaced text in a.txt.", {
        diff: `${lines((index) => ` ${index + 1} context line ${index}`)}\n-1001 original value 999\n+1001 replacement`,
      }),
    },
    {
      name: "write",
      args: { path, content },
      result: textResult("Successfully wrote to a.txt", {
        codePreviewBeforeWrite: { kind: "content", content: previous },
      }),
    },
  ] as const)
    test(`a large expanded ${name} diff in ${style} draws after deferred work and reaches idle`, () => {
      applyPresentationSettings({ toolCallCollapsedStyle: style });
      const renderers = builtinRenderers(name);
      assert.ok(renderers);
      const harness = createToolPresentationHarness(renderers);
      const draw = () => Arr.join(harness.render(120), "\n");
      harness.call(args, { expanded: true });
      harness.result(result, { expanded: true });
      // Only the result diff shows the removed line.
      assert.doesNotMatch(draw(), /original value 999/u);
      for (const task of queued.splice(0)) task();
      assert.match(draw(), /original value 999/u);
      harness.invalidate();
      assert.match(draw(), /original value 999/u);
      assert.equal(queued.length, 0);
    });
