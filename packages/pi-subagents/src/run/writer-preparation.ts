import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import { invalidRequest, type SubagentError, processError, SubagentWriterConflictError } from "./errors.ts";
import type { WriterLeaseContract } from "../boundary/writer-lease.ts";
import { runLock, type WithRunLock, type RunRecord } from "./internal.ts";

export function writerSpawnPreparation({ withLock, writerLeases }: { readonly withLock: WithRunLock; readonly writerLeases: WriterLeaseContract }) {
  const locked = runLock(withLock);
  return (record: RunRecord): Effect.Effect<void, SubagentError> => {
    const { canonicalWriterCwd: canonicalCwd, writerPool: pool } = record;
    if (!canonicalCwd) return Effect.void;
    if (!pool)
      return Effect.fail(processError("prepare writer lease", "writer_pool_state_missing", `Subagent ${record.view.id} has no writer-pool preparation state.`));
    const cancelled = () => invalidRequest("start_cancelled", `Subagent ${record.view.id} lost writer-pool membership during startup.`);
    const attachedLocked = () => record.writerPool === pool && pool.members.has(record.view.id) && !record.stoppedByParent;
    const stillAttached = locked.sync(attachedLocked);
    return Effect.suspend(() => {
      // The owner takes responsibility synchronously with the pool claim. A cancelled
      // waiter must neither reacquire the lock nor fail another writer's preparation.
      let owner = false;
      return Effect.gen(function* () {
        const state = yield* locked.gen(function* () {
          if (!attachedLocked() || record.view.state === "stopping" || record.view.state === "stopped") return yield* cancelled();
          const current = pool.state;
          if (current === "failed") return yield* pool.preparationError ?? cancelled();
          if (current !== "pending" && current !== "preparing" && current !== "held") return yield* cancelled();
          if (current === "pending") owner = pool.claimPreparationLocked();
          return current;
        });
        if (state === "held") return undefined;
        if (state === "preparing") {
          yield* Deferred.await(pool.preparationSettled);
          if (!(yield* stillAttached)) return yield* cancelled();
          return undefined;
        }

        let handedOff = false;
        const lease = yield* Effect.acquireRelease(
          writerLeases
            .acquire({ cwd: canonicalCwd, runId: record.view.id })
            .pipe(
              Effect.mapError((error) =>
                Predicate.isTagged(error, "WriterLeaseConflictError")
                  ? SubagentWriterConflictError.make({ activeId: "unknown-cross-process-writer", activeName: "cross-process writer", message: error.message })
                  : processError("acquire writer lease", "writer_lease_acquire_failed", error.message),
              ),
            ),
          (ownedLease) => (!handedOff || pool.releaseAuthorized ? writerLeases.release(ownedLease).pipe(Effect.orDie) : Effect.void),
        ).pipe(Effect.provideService(Scope.Scope, pool.leaseScope));
        const attached = yield* locked.sync(() => {
          handedOff = record.writerPool === pool && pool.adoptLeaseLocked(lease);
          return handedOff;
        });
        if (!attached) return yield* cancelled();
        const marked = yield* writerLeases
          .markSpawnStarted(lease)
          .pipe(Effect.mapError(({ message }) => processError("mark writer spawn started", "writer_lease_mark_failed", message)));
        yield* locked.sync(() => pool.completePreparationLocked(marked));
        if (!(yield* stillAttached)) return yield* cancelled();
        return undefined;
      }).pipe(
        Effect.onError((cause) =>
          owner
            ? locked.sync(() => {
                if (pool.state !== "preparing") return;
                const error = Option.getOrElse(Cause.findErrorOption(cause), cancelled);
                pool.failPreparationLocked(error);
              })
            : Effect.void,
        ),
      );
    });
  };
}

export type WriterPreparation = ReturnType<typeof writerSpawnPreparation>;
