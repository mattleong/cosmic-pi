import { expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Queue from "effect/Queue";
import type { BackendEvent } from "../../src/backend/model.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import { interruptingScheduler, yieldUntil } from "pi-cosmic-core/testing";
import { WriterLeaseService } from "../../src/boundary/writer-lease.ts";
import { snapshotRun } from "../../src/run/internal.ts";
import { processInitializer } from "../../src/run/process-lifecycle.ts";
import { recordCleanup } from "../../src/run/record-cleanup.ts";
import { writerSpawnPreparation } from "../../src/run/writer-preparation.ts";
import { view } from "../fixtures/run-view.ts";
import {
  backendHandleFixture,
  inertDriver,
  makeRunContext,
  quietDelivery,
  runningAssignment,
  testSettlement,
  type TestRunContext,
} from "./fixtures/run-context.ts";
import { fakeWriterLeaseLayer, leaseCounts } from "./fixtures/service-harness.ts";

const processFixture = () =>
  Effect.gen(function* () {
    const writerLeases = yield* WriterLeaseService;
    const cwd = yield* writerLeases.canonicalize("/project");
    const owner = yield* Scope.fork(yield* Effect.scope);
    const context = yield* makeRunContext({ ownerScope: owner, writerLeases });
    const counts = { spawned: 0, released: 0 };
    const driver = {
      ...inertDriver,
      spawn: () =>
        Effect.acquireRelease(Effect.sync(() => void counts.spawned++).pipe(Effect.andThen(backendHandleFixture())), () =>
          Effect.sync(() => void counts.released++),
        ),
    };
    const newRecord = (id: string) =>
      Effect.gen(function* () {
        return yield* context.newRecord({
          view: view({ id, name: id, state: "starting", writeIntent: "writer" }),
          scope: yield* Scope.fork(owner),
          driver,
          canonicalWriterCwd: cwd,
          writerPool: yield* context.writerPools.joinLocked(cwd, id),
        });
      });
    return { context, owner, counts, newRecord };
  });

const initializer = (context: TestRunContext, prepareBackendSpawn = writerSpawnPreparation(context)) => {
  const cleanup = recordCleanup(context);
  return processInitializer({
    ...context,
    ...cleanup,
    prepareBackendSpawn,
    initialize: (record) => Effect.suspend(() => record.process!.controls.initialize),
    handleBackendEvent: () => Effect.void,
    failRun: (record) => Effect.succeed(snapshotRun(record)),
  });
};

const pauseOnceAfterLock = (context: TestRunContext, reached: () => boolean) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let pending = true;
    const paused: TestRunContext = {
      ...context,
      withLock: (effect) =>
        context.withLock(effect).pipe(
          Effect.tap(() => {
            if (!pending || !reached()) return Effect.void;
            pending = false;
            return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
          }),
        ),
    };
    return { context: paused, entered, release };
  });

for (const stale of [false, true])
  it.effect(`a defective consumer ${stale ? "cannot fail or close a replacement backend" : "cancels pending input and closes a live backend"}`, () =>
    Effect.gen(function* () {
      const context = yield* makeRunContext();
      const events = yield* Queue.unbounded<BackendEvent, Cause.Done>();
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const acknowledged = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const process = yield* backendHandleFixture({
        events,
        cancelPending: () => Deferred.doneUnsafe(cancelled, Effect.void),
        acknowledge: () => Deferred.doneUnsafe(acknowledged, Effect.void),
      });
      const scope = yield* Scope.fork(context.ownerScope);
      const record = yield* context.newRecord({
        scope,
        view: view({ state: "running" }),
        assignment: runningAssignment(1),
        driver: { ...inertDriver, spawn: () => Effect.succeed(process) },
      });
      const cleanup = recordCleanup(context);
      const settlement = testSettlement(context, { delivery: quietDelivery });
      const initialize = processInitializer({
        ...context,
        ...cleanup,
        initialize: () => process.controls.initialize,
        handleBackendEvent: () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(Effect.die("private diagnostic"))),
        failRun: settlement.failRun,
        closeExitedScope: (target, generation) =>
          cleanup.closeExitedScope(target, generation).pipe(Effect.andThen(Deferred.succeed(closed, undefined)), Effect.asVoid),
        prepareBackendSpawn: () => Effect.void,
      });
      yield* initialize(record);
      yield* Queue.offer(events, { type: "run_started", assignmentEpoch: 1 });
      yield* Deferred.await(entered);
      if (stale) {
        const replacement = yield* backendHandleFixture();
        yield* context.commitView(record, () => {
          record.installScopeLocked();
          record.attachProcessLocked(replacement);
          record.assignment = runningAssignment(2);
        });
      }
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(closed);
      expect(Deferred.isDoneUnsafe(acknowledged)).toBe(true);
      expect(Deferred.isDoneUnsafe(cancelled)).toBe(!stale);
      if (stale) {
        expect(record.view.state).toBe("running");
        expect(record.cleanupState.phase).toBe("idle");
        yield* Scope.close(record.scope, Exit.void);
      } else {
        expect(record.view.state).toBe("failed");
        expect(record.view.error).not.toContain("private diagnostic");
        expect(record.process).toBeUndefined();
        expect(record.cleanupState.disposition).toBe("confirmed");
      }
    }),
  );

it.effect("settles an interrupted spawn claim before stop, compensation and session cleanup", () =>
  Effect.gen(function* () {
    const leases = leaseCounts();
    yield* Effect.gen(function* () {
      const fixture = yield* processFixture();
      const record = yield* fixture.newRecord("writer");
      const claim = yield* pauseOnceAfterLock(fixture.context, () => record.backendSpawnAttempt !== undefined);
      const context = claim.context;
      const cleanup = recordCleanup(context);
      const starting = yield* initializer(context)(record).pipe(Effect.forkScoped);
      yield* Deferred.await(claim.entered);
      const spawnSettlement = record.backendSpawnAttempt!.settled;
      record.stopLocked();
      const stopping = yield* cleanup.closeRecordScope(record).pipe(Effect.forkScoped);
      yield* yieldUntil(() => record.cleanupState.phase === "closing");
      expect(stopping.pollUnsafe()).toBeUndefined();
      starting.interruptUnsafe();
      yield* Deferred.succeed(claim.release, undefined);
      expect(Exit.isFailure(yield* Fiber.await(starting))).toBe(true);
      expect(yield* Deferred.isDone(spawnSettlement)).toBe(true);
      expect(record.backendSpawnAttempt).toBeUndefined();
      expect(fixture.counts.spawned).toBe(0);
      yield* Fiber.join(stopping);
      yield* cleanup.closeRecordScope(record);
      expect(record.cleanupState.disposition).toBe("confirmed");
      expect(record.writerPool).toBeUndefined();
      expect(fixture.context.writerPools.size).toBe(0);
      expect(leases.release).toBe(1);
      expect(Result.isFailure(yield* initializer(context)(record).pipe(Effect.result))).toBe(true);
      expect(fixture.counts.spawned).toBe(0);

      const replacement = yield* fixture.newRecord("replacement");
      yield* initializer(context)(replacement);
      expect(fixture.counts.spawned).toBe(1);
      replacement.stoppedByParent = true;
      yield* cleanup.closeRecordScope(replacement);
      yield* Scope.close(fixture.owner, Exit.void);
      expect(fixture.counts).toEqual({ spawned: 1, released: 1 });
      expect(leases.release).toBe(2);
      expect(fixture.context.writerPools.size).toBe(0);
    }).pipe(Effect.provide(fakeWriterLeaseLayer({ counts: leases })));
  }),
);

it.effect("cancels spawn admission while the registry permit remains held", () =>
  Effect.gen(function* () {
    const fixture = yield* processFixture();
    const record = yield* fixture.newRecord("waiting-writer");
    yield* writerSpawnPreparation(fixture.context)(record);
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const holding = yield* fixture.context.withLock(Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))).pipe(Effect.forkScoped);
      yield* Deferred.await(held);
      let admissionWaiting = false;
      const context: TestRunContext = {
        ...fixture.context,
        withLock: (effect) => Effect.sync(() => void (admissionWaiting = true)).pipe(Effect.andThen(fixture.context.withLock(effect))),
      };
      const starting = yield* initializer(context, () => Effect.void)(record).pipe(Effect.forkScoped);
      yield* yieldUntil(() => admissionWaiting);
      expect(record.backendSpawnAttempt).toBeUndefined();
      starting.interruptUnsafe();
      yield* yieldUntil(() => starting.pollUnsafe() !== undefined);
      expect(Exit.isFailure(yield* Fiber.await(starting))).toBe(true);
      expect(holding.pollUnsafe()).toBeUndefined();
      expect(record.backendSpawnAttempt).toBeUndefined();
      expect(fixture.counts.spawned).toBe(0);
      expect(record.process).toBeUndefined();
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    record.stoppedByParent = true;
    yield* recordCleanup(fixture.context).closeRecordScope(record);
    yield* Scope.close(fixture.owner, Exit.void);
    expect(record.cleanupState.disposition).toBe("confirmed");
    expect(fixture.context.writerPools.size).toBe(0);
    expect(fixture.counts).toEqual({ spawned: 0, released: 0 });
  }).pipe(Effect.provide(fakeWriterLeaseLayer())),
);

it.effect("spawn ownership remains reusable across scheduler interruption checkpoints", () =>
  Effect.gen(function* () {
    for (let interruptAt = 1; interruptAt <= 160; interruptAt++) {
      const fixture = yield* processFixture();
      const record = yield* fixture.newRecord(`writer-${interruptAt}`);
      yield* writerSpawnPreparation(fixture.context)(record);
      let checkpoints = 0;
      const scheduler = interruptingScheduler(() => fixture.counts.spawned === 0 && ++checkpoints === interruptAt);
      const starting = yield* initializer(fixture.context)(record).pipe(Effect.provideService(Scheduler.Scheduler, scheduler), Effect.forkScoped);
      yield* Fiber.await(starting);
      expect(record.backendSpawnAttempt, `interruption checkpoint ${interruptAt}`).toBeUndefined();
      record.stoppedByParent = true;
      const cleanup = recordCleanup(fixture.context);
      let compensated = false;
      const compensation = yield* cleanup.closeRecordScope(record).pipe(
        Effect.tap(() => Effect.sync(() => void (compensated = true))),
        Effect.forkScoped,
      );
      yield* yieldUntil(() => compensated);
      yield* Fiber.join(compensation);
      expect(record.cleanupState.disposition).toBe("confirmed");
      expect(fixture.context.writerPools.size).toBe(0);
      const replacement = yield* fixture.newRecord(`replacement-${interruptAt}`);
      yield* initializer(fixture.context)(replacement);
      replacement.stoppedByParent = true;
      yield* cleanup.closeRecordScope(replacement);
      yield* Scope.close(fixture.owner, Exit.void);
      expect(fixture.counts.released).toBe(fixture.counts.spawned);
    }
  }).pipe(Effect.provide(fakeWriterLeaseLayer())),
);
