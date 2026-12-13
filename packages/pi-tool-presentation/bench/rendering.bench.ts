import { initTheme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { assert, test } from "vitest";
import { retainedCodePreviewRenderers, RetainedRendererGate } from "../src/application/renderer-row";
import { withCodePreviewRenderers } from "../src/tools/cooperative-tools";
import { hostToolRow, textResult } from "../testing";

initTheme("dark", false);
const width = 120;
const name = "inspect";
const shell = withCodePreviewRenderers<unknown, unknown, object>(
  { name },
  {},
  { collapsedStyle: "compact", selfShell: true, compactSummary: () => ({ subject: "Workspace inspection", metadata: ["20 files"] }) },
);
const result = { ...textResult(Array.from({ length: 20 }, (_, i) => `src/file-${i}.ts: no issues found`).join("\n")), isError: false };
const history = Array.from({ length: 1000 }, (_, i) => ({ id: `call-${i}`, args: { path: `packages/module-${i}` } }));
const mount = ({ id, args }: (typeof history)[number], renderers: ToolRenderers) => hostToolRow(name, args, renderers, { id, result });

for (const expanded of [false, true]) {
  const render = () => {
    const row = mount({ id: "single", args: { path: "src" } }, shell);
    if (expanded) row.setExpanded(true);
    return row.render(width);
  };
  assert.ok(
    render()
      .join("\n")
      .includes(expanded ? "file-19.ts" : "Workspace inspection"),
  );
  test(`Pi tool row: mount and render ${expanded ? "expanded" : "compact"} at ${width} columns`, async ({ bench }) => {
    await bench("ms/op", () => {
      render();
    }).run();
  });
}

test(`Replay: mount, adopt and draw ${history.length} historical tool rows`, { timeout: 30000 }, async ({ bench }) => {
  await bench("ms/op", () => {
    const gate = new RetainedRendererGate();
    const rows = history.map((entry) =>
      mount(
        entry,
        retainedCodePreviewRenderers(name, undefined, gate, () => shell),
      ),
    );
    gate.markReady();
    for (const row of rows) row.render(width);
    gate.retire();
  }).run({ time: 2000, iterations: 10, warmupIterations: 2 });
});
