import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { recordCleanup } from "../../src/run/record-cleanup.ts";
import { closeRunsLeafFirst } from "../../src/run/shutdown.ts";
import { view } from "../fixtures/run-view.ts";
import { inertDriver, makeRunContext } from "./fixtures/run-context.ts";

it.effect("cancellation before the reclaim permit leaves the transcript available for a later claim", () =>
  Effect.gen(function* () {
    const context = yield* makeRunContext();
    const cleanup = recordCleanup(context);
    const record = yield* context.newRecord({ view: view({ sessionFile: "/transcript" }) });
    yield* cleanup.closeRecordScope(record);
    yield* context.withLock(
      Effect.gen(function* () {
        const waiting = yield* cleanup.reclaimRecordRunState(record).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Fiber.interrupt(waiting);
      }),
    );
    expect(record.view.sessionFile).toBe("/transcript");
    yield* cleanup.reclaimRecordRunState(record);
    expect(record.view.sessionFile).toBeUndefined();
  }),
);

it.effect("a refused cleanup worker leaves the backend available to its live cleanup owner", () =>
  Effect.gen(function* () {
    const context = yield* makeRunContext();
    const ownerScope = yield* Scope.make();
    yield* Scope.close(ownerScope, Exit.void);
    const record = yield* context.newRecord();
    const refused = recordCleanup({ ...context, ownerScope });
    yield* refused.closeRecordScope(record).pipe(Effect.exit);
    yield* recordCleanup(context).closeRecordScope(record);
    expect(yield* Deferred.await(record.cleanupSettlement)).toBe("confirmed");
  }),
);

it.effect("retiring an admitted cleanup worker before it can close the backend settles its waiters without permitting reclaim", () =>
  Effect.gen(function* () {
    const ownerScope = yield* Scope.make();
    const context = yield* makeRunContext({ ownerScope });
    const record = yield* context.newRecord({ view: view({ sessionFile: "/transcript" }) });
    record.backendSpawnAttempt = { scope: record.scope, settled: yield* Deferred.make<void>() };
    const cleanup = recordCleanup(context);
    const caller = yield* cleanup.closeRecordScope(record).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Scope.close(ownerScope, Exit.void);
    yield* Fiber.await(caller);
    expect(yield* Deferred.await(record.cleanupSettlement)).toBe("quarantined");
    yield* closeRunsLeafFirst({ ...context, cleanup });
    expect(record.view.sessionFile).toBe("/transcript");
  }),
);

it.effect("interrupted reclamation preserves the transcript reference and prohibits replay at shutdown", () =>
  Effect.gen(function* () {
    const context = yield* makeRunContext();
    const cleanup = recordCleanup(context);
    const entered = yield* Deferred.make<void>();
    let attempts = 0;
    const record = yield* context.newRecord({
      view: view({ sessionFile: "/transcript" }),
      driver: {
        ...inertDriver,
        reclaimRunState: () => {
          attempts++;
          return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        },
      },
    });
    yield* cleanup.closeRecordScope(record);
    const owner = yield* cleanup.reclaimRecordRunState(record).pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(owner);
    expect(record.view.cleanup).toMatchObject({ disposition: "quarantined", recovery: "manual" });
    expect(record.view.sessionFile).toBe("/transcript");
    yield* closeRunsLeafFirst({ ...context, cleanup });
    expect(attempts).toBe(1);
  }),
);

it.effect("candidate reclaim timeout still releases its writer but leaves its continuation quarantined", () =>
  Effect.gen(function* () {
    const context = yield* makeRunContext();
    const cleanup = recordCleanup(context);
    const record = yield* context.newRecord({ driver: { ...inertDriver, reclaimRunState: () => Effect.never } });
    const cwd = yield* context.writerLeases.canonicalize("/project");
    record.writerPool = yield* context.writerPools.joinLocked(cwd, record.view.id);
    yield* cleanup.closeCandidateScope(record);
    const owner = yield* cleanup.reclaimCandidateRunState(record).pipe(Effect.flip, Effect.forkScoped);
    yield* TestClock.adjust("5 seconds");
    const failure = yield* Fiber.join(owner);
    yield* cleanup.closeRecordScope(record);
    expect(context.writerPools.size).toBe(0);
    expect(yield* Deferred.await(record.cleanupSettlement)).toBe("quarantined");
    expect(record.view.cleanup?.diagnostic?.code).toBe(failure.code);
  }),
);

it.effect("a throwing reclaim driver cannot skip shutdown of the next backend", () =>
  Effect.gen(function* () {
    const context = yield* makeRunContext();
    const cleanup = recordCleanup(context);
    const broken = yield* context.newRecord({
      view: view({ id: "broken" }),
      driver: {
        ...inertDriver,
        reclaimRunState: () => {
          throw new Error("driver failed");
        },
      },
    });
    const sibling = yield* context.newRecord({ view: view({ id: "sibling", sessionFile: "/sibling" }) });
    const closed = yield* Deferred.make<void>();
    yield* Scope.addFinalizer(sibling.scope, Deferred.succeed(closed, undefined));
    yield* closeRunsLeafFirst({ ...context, cleanup });
    expect(broken.view.cleanup).toMatchObject({ disposition: "quarantined", diagnostic: { phase: "backend-scope" } });
    expect(yield* Deferred.isDone(closed)).toBe(true);
    expect(sibling.view.sessionFile).toBeUndefined();
  }),
);
