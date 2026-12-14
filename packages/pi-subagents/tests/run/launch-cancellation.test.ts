import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { yieldUntil } from "pi-cosmic-core/testing";
import { allocateRuntimeNamespace, identityAllocators } from "../../src/run/identity.ts";
import type { RunRecord, WithRunLock } from "../../src/run/internal.ts";
import { launchOperations } from "../../src/run/launch.ts";
import { MAX_RETAINED_RUNS } from "../../src/run/limits.ts";
import { recordCleanup } from "../../src/run/record-cleanup.ts";
import { workspaceControlContext } from "../../src/run/workspace-binding.ts";
import { workspaceLaunchOperations } from "../../src/run/workspace-launch.ts";
import { writerSpawnPreparation } from "../../src/run/writer-preparation.ts";
import { view } from "../fixtures/run-view.ts";
import { inertDriver, makeRunContext, quietDelivery, testSettlement } from "./fixtures/run-context.ts";
import { request } from "./fixtures/service-harness.ts";

const fixture = (withLock: WithRunLock) =>
  Effect.gen(function* () {
    const records = new Map<string, RunRecord>();
    const context = yield* makeRunContext({ withLock, records });
    const cleanup = recordCleanup(context);
    const launch = launchOperations({
      ...context,
      ...identityAllocators(allocateRuntimeNamespace()),
      driver: inertDriver,
      cleanup,
      delivery: quietDelivery,
      settle: testSettlement(context, { delivery: quietDelivery }).settle,
      isClosed: () => false,
      initializeProcess: () => Effect.die("unexpected initialization"),
      submitPrompt: () => Effect.die("unexpected prompt"),
      workspaces: { bind: () => undefined, heldLaunchSlots: () => ({ direct: 0, tree: 0 }) },
      admitLocked: (record) =>
        Effect.sync(() => {
          records.set(record.view.id, record);
        }),
    });
    return { context, records, launch };
  });

for (const stage of ["writer validation", "launch admission", "writer preparation"] as const)
  it.effect(`cancels ${stage} before the registry permit becomes available`, () =>
    Effect.gen(function* () {
      const permit = yield* Semaphore.make(0);
      const waiting = yield* Deferred.make<void>();
      const { context, records, launch } = yield* fixture((effect) => Deferred.succeed(waiting, undefined).pipe(Effect.andThen(permit.withPermits(1)(effect))));
      const cwd = yield* context.writerLeases.canonicalize("/project");
      const pool = yield* context.writerPools.joinLocked(cwd, "writer");
      const writer = yield* context.newRecord({
        view: view({ id: "writer", state: "starting", writeIntent: "writer" }),
        canonicalWriterCwd: cwd,
        writerPool: pool,
      });
      const operation =
        stage === "writer preparation"
          ? writerSpawnPreparation(context)(writer)
          : launch.start(request({ writeIntent: stage === "writer validation" ? "writer" : "read-only" }));
      const start = yield* operation.pipe(Effect.asVoid, Effect.forkScoped);
      yield* Deferred.await(waiting);
      start.interruptUnsafe();
      yield* yieldUntil(() => start.pollUnsafe() !== undefined).pipe(Effect.ensuring(permit.release(1)));
      expect(Exit.isFailure(yield* Fiber.await(start))).toBe(true);
      expect(records.size).toBe(1);
      expect(pool.state).toBe("pending");
      yield* recordCleanup(context).closeRecordScope(writer);
    }),
  );

for (const kind of ["writer", "read-only", "exclusion"] as const)
  it.effect(`cancels a queued workspace ${kind} without waiting for or claiming its directory`, () =>
    Effect.gen(function* () {
      const permit = yield* Semaphore.make(0);
      const queued = yield* Deferred.make<void>();
      const context = yield* workspaceControlContext({
        ...(yield* makeRunContext()),
        withLock: (effect) => Deferred.succeed(queued, undefined).pipe(Effect.andThen(permit.withPermit(effect))),
        engine: undefined,
        ownerId: "owner",
        initialMode: "shared-checkout",
        worktreeCreate: [],
        isClosed: () => false,
      });
      const unexpected = () => Effect.die(`Started cancelled ${kind} operation`);
      const action =
        kind === "exclusion"
          ? context.excludeTrees(Effect.succeed({ exclusion: { artifactRoot: "/project" } }), unexpected)
          : workspaceLaunchOperations(context).withLaunch(request({ writeIntent: kind }), unexpected);
      const fiber = yield* action.pipe(Effect.forkScoped);
      yield* Deferred.await(queued);
      fiber.interruptUnsafe();
      yield* yieldUntil(() => fiber.pollUnsafe() !== undefined).pipe(Effect.ensuring(permit.release(1)));
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      expect(context.state.launchReservations.size + context.state.exclusions.size).toBe(0);
    }),
  );

it.effect("cancels a child launch without waiting for its parent's pending report", () =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const checked = yield* Deferred.make<void>();
    const { context, records, launch } = yield* fixture((effect) =>
      lock
        .withPermits(1)(effect)
        .pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
    );
    const pending = yield* Deferred.make<void>();
    const parent = yield* context.newRecord({ view: view({ state: "running" }), reportPending: pending });
    const start = yield* launch.start(request({ parentRunId: parent.view.id })).pipe(Effect.forkScoped);
    yield* Deferred.await(checked);
    start.interruptUnsafe();
    yield* yieldUntil(() => start.pollUnsafe() !== undefined).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          parent.reportPending = undefined;
          Deferred.doneUnsafe(pending, Effect.void);
        }),
      ),
    );
    expect(records.size).toBe(1);
  }),
);

const pauseAfterClaim = (claimed: () => boolean) =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const dependencies = yield* fixture((effect) =>
      lock
        .withPermits(1)(effect)
        .pipe(
          Effect.tap(() => {
            if (!claimed() || Deferred.isDoneUnsafe(entered)) return Effect.void;
            return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
          }),
        ),
    );
    const cancel = <A, E>(operation: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const start = yield* operation.pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        start.interruptUnsafe();
        yield* Deferred.succeed(release, undefined);
        expect(Exit.isFailure(yield* Fiber.await(start))).toBe(true);
      });
    return { ...dependencies, cancel };
  });

it.effect("settles an interrupted preparation owner instead of stranding the pool", () =>
  Effect.gen(function* () {
    const { context, cancel } = yield* pauseAfterClaim((): boolean => pool.state === "preparing");
    const cwd = yield* context.writerLeases.canonicalize("/project");
    const pool = yield* context.writerPools.joinLocked(cwd, "writer");
    const writer = yield* context.newRecord({
      view: view({ id: "writer", state: "starting", writeIntent: "writer" }),
      canonicalWriterCwd: cwd,
      writerPool: pool,
    });
    yield* cancel(writerSpawnPreparation(context)(writer));
    expect(pool.state).toBe("failed");
    expect(Deferred.isDoneUnsafe(pool.preparationSettled)).toBe(true);
    yield* recordCleanup(context).closeRecordScope(writer);
    expect(context.writerPools.size).toBe(0);
  }),
);

it.effect("clears an interrupted eviction reservation before private state is touched", () =>
  Effect.gen(function* () {
    const { context, launch, records, cancel } = yield* pauseAfterClaim((): boolean => candidate.evictionClaim !== undefined);
    const candidate = yield* context.newRecord({ view: view({ id: "oldest", state: "completed", endedAt: 0 }) });
    for (let i = 1; i < MAX_RETAINED_RUNS; i++) yield* context.newRecord({ view: view({ id: `done-${i}`, state: "completed", endedAt: i }) });
    yield* cancel(launch.start(request()));
    expect(records.size).toBe(MAX_RETAINED_RUNS);
    expect(candidate.evictionClaim).toBeUndefined();
    expect(candidate.reclaimPhase).toBe("pending");
  }),
);

it.effect("settles a writer interrupted as admission releases the registry permit", () =>
  Effect.gen(function* () {
    const { records, launch, context, cancel } = yield* pauseAfterClaim((): boolean => records.size > 0);
    yield* cancel(launch.start(request({ writeIntent: "writer" })));
    const [writer] = records.values();
    expect(writer?.view.state).toBe("stopped");
    expect(writer?.initialization).toBeUndefined();
    expect(writer?.cleanupState.disposition).toBe("confirmed");
    expect(context.writerPools.size).toBe(0);
  }),
);
