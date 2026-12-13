import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { BackendHandle } from "../backend/model.ts";
import { runLock, isCleanupOwed, isInactiveRunRecord, isStopClaimedRunRecord, type RunContext, type RunRecord, type WithRunLock } from "./internal.ts";
import type { SubagentError } from "./errors.ts";
import { invalidRequest, SubagentProcessError } from "./errors.ts";
import type { RunEventHandler } from "./events.ts";
import type { RunRecordCleanup } from "./record-cleanup.ts";
import type { RunSettlement } from "./settlement.ts";
import type { WriterPreparation } from "./writer-preparation.ts";

export function processControlOperations(withLock: WithRunLock) {
  const locked = runLock(withLock);
  const runControl = Effect.fn("SubagentProcessLifecycle.runControl")(function* <A>(
    record: RunRecord,
    use: (handle: BackendHandle) => Effect.Effect<A, SubagentError>,
    attemptToken?: string,
  ): Effect.fn.Return<A, SubagentError> {
    const transport = yield* locked.gen(function* () {
      if (attemptToken !== undefined && (record.assignment.attemptToken !== attemptToken || record.assignment.phase !== "issuing"))
        return yield* invalidRequest("start_cancelled", `Subagent ${record.view.id} changed assignment before its prompt could be sent.`);
      const process = record.process;
      if (!process || isInactiveRunRecord(record) || isCleanupOwed(record))
        return yield* SubagentProcessError.make({ operation: "control", message: `Subagent ${record.view.id} has no active backend handle.` });
      return yield* use(process).pipe(Effect.forkChild({ startImmediately: true }));
    });
    return yield* Fiber.join(transport);
  });

  return {
    initialize: (record: RunRecord) => runControl(record, (process) => process.controls.initialize),
    startPrompt: (record: RunRecord, message: string, attemptToken: string) =>
      runControl(record, (process) => process.controls.start(message, record.assignment.epoch), attemptToken),
    steer: (record: RunRecord, message: string) => runControl(record, (process) => process.controls.steer(message)),
    interrupt: (record: RunRecord) => runControl(record, (process) => process.controls.interrupt),
  };
}

export type RunProcessControls = ReturnType<typeof processControlOperations>;

interface RunProcessInitializerDependencies extends Pick<RunContext, "ownerScope" | "withLock" | "commitView"> {
  readonly initialize: RunProcessControls["initialize"];
  readonly handleBackendEvent: RunEventHandler;
  readonly prepareBackendSpawn: WriterPreparation;
  readonly markCleanupPending: RunRecordCleanup["markCleanupPending"];
  readonly closeExitedScope: RunRecordCleanup["closeExitedScope"];
  readonly failRun: RunSettlement["failRun"];
}

// Keep the spawn claim until attachment is published. A concurrent close waits on
// this claim, but the driver's spawn runs outside the registry lock.
const spawnProcess = (record: RunRecord, scope: Scope.Closeable, withLock: WithRunLock, commitView: RunContext["commitView"]) =>
  Effect.suspend(() => {
    const locked = runLock(withLock);
    const attempt = { scope, settled: Deferred.makeUnsafe<void>() };
    let claimed = false;
    return Effect.gen(function* () {
      const request = yield* locked.sync(() => {
        if (record.scope !== scope || record.cleanupState.phase !== "idle" || isStopClaimedRunRecord(record) || record.backendSpawnAttempt) return undefined;
        record.backendSpawnAttempt = attempt;
        claimed = true;
        return record.launch;
      });
      if (!request) return yield* invalidRequest("start_cancelled", `Subagent ${record.view.id} was stopped before backend spawn.`);
      const process = yield* record.driver.spawn(request).pipe(Effect.provideService(Scope.Scope, scope));
      const attached = yield* commitView(record, () => {
        if (record.scope !== scope || record.backendSpawnAttempt !== attempt || record.cleanupState.phase !== "idle" || isStopClaimedRunRecord(record))
          return false;
        record.process = process;
        record.view = { ...record.view, ...(process.pid !== undefined && { pid: process.pid }) };
        return true;
      });
      if (!attached) return yield* invalidRequest("start_cancelled", `Subagent ${record.view.id} was stopped during startup.`);
      return process;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          claimed
            ? locked.sync(() => {
                if (record.backendSpawnAttempt === attempt) record.backendSpawnAttempt = undefined;
                Deferred.doneUnsafe(attempt.settled, Effect.void);
              })
            : Effect.void,
        ),
      ),
    );
  });

export function processInitializer(dependencies: RunProcessInitializerDependencies) {
  const { ownerScope, withLock, commitView, initialize, handleBackendEvent, prepareBackendSpawn, markCleanupPending, closeExitedScope, failRun } = dependencies;
  const installProcess = (record: RunRecord) => {
    const scope = record.scope;
    return Effect.gen(function* () {
      yield* prepareBackendSpawn(record);
      const process = yield* spawnProcess(record, scope, withLock, commitView);
      const readCurrentProcess = Effect.sync(() => record.scope === scope && record.process === process);
      const isCurrentProcess = withLock(readCurrentProcess);
      const eventConsumer = yield* Stream.fromQueue(process.events).pipe(
        Stream.runForEach((event) =>
          // Each field changes in one locked assignment, and this pairing turns false only once,
          // so an unlocked read is as current as a locked one and keeps hot events off the lock.
          readCurrentProcess.pipe(
            Effect.flatMap((isCurrent) =>
              isCurrent
                ? handleBackendEvent(record, event, process).pipe(Effect.catch((error) => failRun(record, error.message, error).pipe(Effect.asVoid)))
                : Effect.void,
            ),
            Effect.ensuring(Effect.sync(() => process.acknowledge(event))),
          ),
        ),
        Effect.ignoreCause,
        Effect.forkIn(scope, { startImmediately: true }),
      );
      yield* process.awaitExit.pipe(
        Effect.flatMap((event) =>
          isCurrentProcess.pipe(
            Effect.flatMap((isCurrent) =>
              isCurrent
                ? markCleanupPending(record, scope).pipe(
                    Effect.andThen(Fiber.join(eventConsumer).pipe(Effect.andThen(handleBackendEvent(record, event, process)))),
                  )
                : Effect.void,
            ),
          ),
        ),
        Effect.catch((error) => failRun(record, error.message, error).pipe(Effect.asVoid)),
        // A closing session scope refuses this fork; shutdown then closes every run's scope.
        Effect.ensuring(closeExitedScope(record, scope).pipe(Effect.forkIn(ownerScope, { startImmediately: true }), Effect.asVoid)),
        Effect.forkIn(scope, { startImmediately: true }),
      );
      return process;
    });
  };

  return (record: RunRecord) => installProcess(record).pipe(Effect.andThen(initialize(record)));
}

export type RunProcessInitializer = ReturnType<typeof processInitializer>;
