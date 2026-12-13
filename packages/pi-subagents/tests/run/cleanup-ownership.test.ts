import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { installRecordScope } from "../../src/run/internal.ts";
import { recordCleanup } from "../../src/run/record-cleanup.ts";
import { backendHandleFixture, makeRunContext, runRecordFixture } from "./fixtures/run-context.ts";

it.effect("a cancelled stop still withdraws handover and finishes cleanup after every caller leaves", () =>
  Effect.gen(function* () {
    const context = yield* makeRunContext();
    const cleanup = recordCleanup(context);
    const cwd = yield* context.writerLeases.canonicalize("/project");
    const record = yield* runRecordFixture();
    record.writerPool = yield* context.writerPools.joinLocked(cwd, record.view.id);
    const closing = yield* Deferred.make<void>();
    yield* Scope.addFinalizer(record.scope, Deferred.succeed(closing, undefined).pipe(Effect.andThen(Effect.sleep("1 second"))));
    const candidate = yield* cleanup.closeCandidateScope(record).pipe(Effect.forkScoped);
    yield* Deferred.await(closing);
    const stop = yield* cleanup.closeRecordScope(record).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Fiber.interrupt(candidate);
    yield* Fiber.interrupt(stop);
    expect(context.writerPools.size).toBe(1);
    expect(yield* Deferred.isDone(record.cleanupSettlement)).toBe(false);
    yield* TestClock.adjust("1 second");
    expect(yield* Deferred.await(record.cleanupSettlement)).toBe("confirmed");
    expect(context.writerPools.size).toBe(0);
  }),
);

const uncertainBackend = Effect.gen(function* () {
  const entered = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  const process = yield* backendHandleFixture({
    cleanupVerifier: {
      canVerify: () => true,
      diagnostic: () => ({ phase: "process-group", message: "Still present" }),
      verify: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(resume))),
    },
  });
  return { entered, resume, process };
});

it.effect("stale verification cannot release a newer writer, and cancelling its verification waiters leaves the new owner running", () =>
  Effect.gen(function* () {
    const context = yield* makeRunContext();
    const cleanup = recordCleanup(context);
    const old = yield* uncertainBackend;
    const record = yield* runRecordFixture({ process: old.process });
    const cwd = yield* context.writerLeases.canonicalize("/project");
    record.writerPool = yield* context.writerPools.joinLocked(cwd, record.view.id);
    yield* Scope.addFinalizer(record.scope, Effect.die("unconfirmed"));
    yield* cleanup.closeRecordScope(record);
    const stale = yield* cleanup.verifyCleanup(record).pipe(Effect.forkScoped);
    yield* Deferred.await(old.entered);

    // Supersede the backend while the old verifier is outside the registry lock.
    const next = yield* uncertainBackend;
    installRecordScope(record);
    record.process = next.process;
    yield* Scope.addFinalizer(record.scope, Effect.die("unconfirmed"));
    yield* cleanup.closeRecordScope(record);
    const owner = yield* cleanup.verifyCleanup(record).pipe(Effect.forkScoped);
    yield* Deferred.await(next.entered);
    const joiner = yield* cleanup.verifyCleanup(record).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Fiber.interrupt(joiner);
    yield* Fiber.interrupt(owner);
    yield* Deferred.succeed(old.resume, undefined);
    yield* Fiber.join(stale);
    expect(context.writerPools.size).toBe(1);
    expect(record.process).toBe(next.process);
    expect(yield* Deferred.isDone(record.cleanupSettlement)).toBe(false);
    yield* Deferred.succeed(next.resume, undefined);
    expect(yield* Deferred.await(record.cleanupSettlement)).toBe("confirmed");
    expect(context.writerPools.size).toBe(0);
  }),
);
