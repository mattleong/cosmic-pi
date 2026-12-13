import { expect, it } from "@effect/vitest";
import { initialCleanup, requestCleanup, settleCleanup, type CleanupState } from "../../src/run/cleanup-state.ts";

const actions = ["close", "candidate", "verify", "success", "retryable", "manual", "stale"] as const;
type Action = (typeof actions)[number];
type Model = "open" | "closing" | "candidate" | "handover" | "releasing" | "retryable" | "manual" | "verifying" | "confirmed";

// Unlisted operations have no authority. In particular a stale success never releases the lease.
const transitions: Record<Model, Partial<Record<Action, Model>>> = {
  open: { close: "closing", candidate: "candidate" },
  closing: { success: "confirmed", retryable: "retryable", manual: "manual" },
  candidate: { close: "closing", success: "handover", retryable: "retryable", manual: "manual" },
  handover: { close: "releasing" },
  releasing: { success: "confirmed", retryable: "manual", manual: "manual" },
  retryable: { verify: "verifying" },
  manual: {},
  verifying: { success: "confirmed", retryable: "retryable", manual: "manual" },
  confirmed: {},
};

function describePhase(state: CleanupState) {
  if (state.phase === "idle") return "open";
  if (state.phase === "quarantined") return state.recoverable ? "retryable" : "manual";
  return state.phase;
}

function check(state: CleanupState, model: Model, last: symbol, path: Action[]): void {
  if (path.length === 6) return;
  for (const action of actions) {
    const expected = transitions[model][action] ?? model;
    const token = "token" in state ? state.token : last;
    const next =
      action === "close" || action === "candidate" || action === "verify"
        ? requestCleanup(state, action, Symbol())
        : action === "stale"
          ? settleCleanup(state, last, "success")
          : settleCleanup(state, token, action);
    const observed = describePhase(next);
    const duplicate = "token" in state && "token" in next && state.token !== next.token;
    if (observed !== expected || duplicate || (next.disposition === "confirmed") !== (expected === "confirmed"))
      throw new Error(`Unexpected cleanup after ${[...path, action].join(" → ")}: ${observed}, expected ${expected}`);
    check(next, expected, "token" in next ? last : token, [...path, action]);
  }
}

it("matches the cleanup protocol across short operation sequences, including stale successes during a second verification", () => {
  expect(() => check(initialCleanup, "open", Symbol(), [])).not.toThrow();
});
