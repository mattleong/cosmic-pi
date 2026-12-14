import { describe, expect, it } from "@effect/vitest";
import { advanceInterrupt, advanceIssue, issueAssignment, receiveSettlement, reserveInterrupt, type AssignmentState } from "../../src/run/assignment-state.ts";

const attempt = { epoch: 7, attemptToken: "current" };
const running: AssignmentState<symbol> = { ...attempt, phase: "running" };
const evidence = { terminal: undefined, isCurrent: () => true };

describe("assignment transitions", () => {
  for (const order of [
    ["started", "uncertain"],
    ["uncertain", "started"],
    ["started", "confirmed"],
  ] as const)
    it(`replays a buffered settlement once after ${order.join(" then ")}`, () => {
      const received = receiveSettlement(issueAssignment(attempt), attempt.epoch, evidence);
      if (received.action !== "buffer") throw new Error("A pending issue did not buffer its settlement");
      expect(advanceIssue(received.next, "old", "confirmed")).toBeUndefined();
      const first = advanceIssue(received.next, attempt.attemptToken, order[0])!;
      expect(first.replay).toBeUndefined();
      const second = advanceIssue(first.next, attempt.attemptToken, order[1])!;
      expect(second.replay).toBe(evidence);
      expect(advanceIssue(second.next, attempt.attemptToken, "confirmed")).toBeUndefined();
    });

  it("only dispatches the current reservation once and cannot release a retry with stale evidence", () => {
    const first = Symbol();
    const retry = Symbol();
    const admitted = reserveInterrupt(running, first)!;
    expect(advanceInterrupt(admitted, first, "acknowledged")).toBeUndefined();
    const sent = advanceInterrupt(admitted, first, "dispatch")!;
    expect(advanceInterrupt(sent, first, "dispatch")).toBeUndefined();
    const released = advanceInterrupt(sent, first, "refused")!;
    const next = reserveInterrupt(released, retry)!;
    for (const event of ["dispatch", "acknowledged", "settled", "refused", "uncertain"] as const) expect(advanceInterrupt(next, first, event)).toBeUndefined();
    expect(advanceInterrupt(next, retry, "dispatch")).toBeDefined();
  });

  it("retains an uncertain abort for a late settlement, never for another dispatch", () => {
    const claim = Symbol();
    const sent = advanceInterrupt(reserveInterrupt(running, claim)!, claim, "dispatch")!;
    const uncertain = advanceInterrupt(sent, claim, "uncertain")!;
    expect(reserveInterrupt(uncertain, Symbol())).toBeUndefined();
    expect(advanceInterrupt(uncertain, claim, "dispatch")).toBeUndefined();
    expect(advanceInterrupt(uncertain, claim, "refused")).toBeUndefined();
    const paused = advanceInterrupt(uncertain, claim, "settled")!;
    expect(paused.phase).toBe("paused");
    expect(receiveSettlement(paused, attempt.epoch, evidence).action).toBe("ignore");
    expect(receiveSettlement(running, attempt.epoch - 1, evidence).action).toBe("ignore");
  });
});
