import { expect } from "vitest";
import { profileCandidate } from "../fixtures/profiles.ts";
import { chooseFromPage, settleTurn, workspaceHarness } from "../fixtures/profile-workspace.ts";
import { effectTest, step } from "../support/effect-test.ts";

effectTest("replaces a pinned candidate context with auto without changing its other settings", function* () {
  const candidate = profileCandidate("test/reviewer", { effort: "high", context: "fork" });
  const { component, candidates } = workspaceHarness({ initialFocus: "fields", initialField: "context" }, [candidate]);
  chooseFromPage(component, "\r", "auto");
  yield* step(settleTurn);
  expect(candidates()).toEqual([{ ...candidate, context: "auto" }]);
});
