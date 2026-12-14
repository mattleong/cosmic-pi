import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { turnInputGates } from "../../src/run/turn-input.ts";
import { view } from "../fixtures/run-view.ts";
import { makeRunContext, runningAssignment, quietDelivery, testSettlement } from "./fixtures/run-context.ts";

describe("turn-input admission", () => {
  it.effect("a cancelled waiter and a repeated release cannot drain another input", () =>
    Effect.gen(function* () {
      const context = yield* makeRunContext();
      const gates = turnInputGates(context.withLock);
      const record = yield* context.newRecord();
      const first = gates.admitTurnInput(record);
      const second = gates.admitTurnInput(record);
      const wait = gates.pendingTurnInput(record)!;
      const cancelled = yield* wait.pipe(Effect.forkChild({ startImmediately: true }));
      const settlement = yield* wait.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(cancelled);
      yield* first();
      yield* first();
      expect(gates.pendingTurnInput(record)).toBeDefined();
      expect(settlement.pollUnsafe()).toBeUndefined();
      yield* second();
      yield* Fiber.join(settlement);
      expect(gates.pendingTurnInput(record)).toBeUndefined();
    }),
  );

  it.effect("rechecks input admitted between draining and the settlement commit", () =>
    Effect.gen(function* () {
      const context = yield* makeRunContext();
      const gates = turnInputGates(context.withLock);
      const record = yield* context.newRecord({ view: view({ state: "running" }), assignment: runningAssignment(1) });
      const first = gates.admitTurnInput(record);
      const waiting = yield* Deferred.make<void>();
      const drained = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const waitingAgain = yield* Deferred.make<void>();
      const settlement = testSettlement(context, {
        delivery: quietDelivery,
        pendingTurnInput: (run) => {
          const wait = gates.pendingTurnInput(run);
          if (!wait) return undefined;
          if (Deferred.isDoneUnsafe(waiting)) return Deferred.succeed(waitingAgain, undefined).pipe(Effect.andThen(wait));
          return Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(wait),
            Effect.andThen(Deferred.succeed(drained, undefined)),
            Effect.andThen(Deferred.await(resume)),
          );
        },
      });
      const settling = yield* settlement.runSettledFromBackend(record, 1, { stopReason: "stop", text: "Report." }).pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      yield* first();
      yield* Deferred.await(drained);
      const second = gates.admitTurnInput(record);
      yield* Deferred.succeed(resume, undefined);
      yield* Deferred.await(waitingAgain);
      expect(record.view.state).toBe("running");
      yield* second();
      yield* Fiber.join(settling);
      expect(record.view).toMatchObject({ state: "completed", finalText: "Report." });
    }),
  );
});
