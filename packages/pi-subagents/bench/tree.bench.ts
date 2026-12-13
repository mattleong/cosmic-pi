import { assert, test } from "vitest";
import { SUBAGENT_ROOT_RUN_ID } from "../src/run/model.ts";
import { projectRunTree } from "../src/run/tree.ts";
import { runIdFixture, view } from "../tests/fixtures/run-view.ts";

for (const size of [32, 512]) {
  // Breadth-first numbering, with one top-level agent and up to eight children per agent.
  const records = new Map(
    Array.from({ length: size }, (_, i) => {
      const id = runIdFixture(i);
      const parentRunId = i === 0 ? SUBAGENT_ROOT_RUN_ID : runIdFixture(Math.floor((i - 1) / 8));
      const depth = i === 0 ? 1 : i <= 8 ? 2 : i <= 72 ? 3 : 4;
      const { name, assignmentEpoch, ...stored } = view({ id, parentRunId, depth });
      const record = { view: stored, launch: { name }, assignment: { epoch: assignmentEpoch }, warningSlots: {} };
      return [id, record] as const;
    }),
  );
  const leaf = records.get(runIdFixture(size - 1));
  assert.ok(leaf);
  assert.equal(projectRunTree(records)[0]?.descendantCount, size - 1);

  test(`projectRunTree: ${size} runs, one changed leaf`, async ({ bench }) => {
    await bench("ms/op", () => {
      leaf.view = { ...leaf.view, lastActivityAt: leaf.view.lastActivityAt + 1 };
      projectRunTree(records);
    }).run();
  });
}
