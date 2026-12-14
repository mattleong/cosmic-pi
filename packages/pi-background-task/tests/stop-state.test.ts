import { expect, it } from "@effect/vitest";
import { endGrace, planStop, type StopState } from "../src/task/stop-state.ts";

const requests = [
  { source: "user", force: false },
  { source: "agent", force: true },
  { source: "shutdown", force: false },
  { source: "timeout", force: false },
] as const;

it("keeps the first stop's deadline and outcome through repeats, internal joins and grace expiry", () => {
  for (const first of requests) {
    for (const exited of [true, false]) {
      const initial = planStop(undefined, first, exited, 200);
      expect(initial.action).toBe(first.force ? "force" : "grace");
      const outcome = exited ? undefined : first.source === "timeout" ? "timed_out" : "stopped";
      const repeat = (stop: StopState, open: boolean, depth: number) => {
        expect(stop.graceMs).toBe(200);
        expect(stop.outcome).toBe(outcome);
        if (depth === 0) return;
        for (const next of requests) {
          const plan = planStop(stop, next, true, 900);
          const internal = next.source === "timeout" || next.source === "shutdown";
          expect(plan.action).toBe(open && internal ? "join" : "escalate");
          repeat(plan.stop, open, depth - 1);
        }
        repeat(endGrace(stop), false, depth - 1);
      };
      repeat(initial.stop, !first.force, 3);
    }
  }
});
