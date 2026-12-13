import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { yieldUntil } from "pi-cosmic-core/testing";
import { MAIN } from "./fixtures/agent-main.ts";
import { gatedReportArchive } from "./fixtures/run-context.ts";
import {
  completeLocalRun,
  fakeWriterLeaseLayer,
  latestProjectedRun,
  localServiceFixture,
  request,
  runView,
  waitForCompleted,
  withService,
} from "./fixtures/service-harness.ts";

describe("stop ownership", () => {
  it.effect("retires a writer preparing the shared lease and a follower waiting for it without spawning", () =>
    Effect.gen(function* () {
      const acquireGate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const leases = fakeWriterLeaseLayer({ acquireGate, onAcquireStarted: () => Deferred.doneUnsafe(started, Effect.void) });
      const { fake, layer, projections } = localServiceFixture({}, undefined, undefined, leases);
      yield* withService(layer, function* (service) {
        const start = (name: string) => service.startSessionOwned(request({ name, writeIntent: "writer" })).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* start("owner");
        yield* Deferred.await(started);
        yield* start("follower");
        yield* yieldUntil(() => projections.at(-1)?.runs.length === 2);
      });
      expect(fake.controls).toHaveLength(0);
    }),
  );

  it.effect("blocks both resume paths until every stop of a terminal parent's descendants finishes", () => {
    const { fake, layer, projections } = localServiceFixture();
    return withService(layer, function* (service) {
      const parent = yield* service.start(request({ name: "parent" }));
      const first = yield* service.startSessionOwnedFrom(parent.id, request({ name: "first" }));
      const second = yield* service.startSessionOwnedFrom(parent.id, request({ name: "second" }));
      yield* completeLocalRun(service, fake.controls[0]!, parent.id);
      const gate = yield* Deferred.make<void>();
      fake.controls[2]!.gateRelease(gate);
      const stopping = yield* service.stop(parent.id).pipe(Effect.forkScoped({ startImmediately: true }));
      const denied = yield* Effect.gen(function* () {
        yield* yieldUntil(() => latestProjectedRun(projections, second.id)?.state === "stopping");
        // An overlapping stop of just this child must not release its parent's claim.
        yield* service.stop(first.id);
        const message = yield* service.agentSend(MAIN, first.id, "Continue.").pipe(Effect.flip);
        const direct = yield* service.resume(first.id).pipe(Effect.flip);
        return { message, direct };
      }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined)));
      yield* Fiber.join(stopping);
      expect(denied.message).toMatchObject({ code: "agent_unavailable" });
      expect(denied.direct).toMatchObject({ code: "resume_state_invalid" });
      expect((yield* runView(service, first.id)).state).toBe("stopped");
      expect((yield* service.resume(first.id)).state).toBe("running");
    });
  });

  it.effect("cancels a stop waiting for a descendant report without claiming the tree", () =>
    Effect.gen(function* () {
      const gate = yield* gatedReportArchive;
      const { fake, layer } = localServiceFixture({ archiveReport: gate.archive });
      yield* withService(layer, function* (service) {
        const parent = yield* service.start(request({ name: "parent" }));
        const child = yield* service.startSessionOwnedFrom(parent.id, request({ name: "child" }));
        fake.controls[1]!.settle("Child report.");
        yield* Deferred.await(gate.entered);
        const stop = yield* service.stop(parent.id).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Fiber.interrupt(stop);
        yield* Deferred.succeed(gate.release, undefined);
        yield* waitForCompleted(service, child.id);
        expect((yield* runView(service, parent.id)).state).toBe("running");
      });
    }),
  );
});
