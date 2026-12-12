import * as Fn from "effect/Function";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import { invalidRequest, type SubagentError, processError, SubagentWriterConflictError } from "./errors.ts";
import { runLock, type RunContext, type RunRecord } from "./internal.ts";

export function writerSpawnPreparation({ withLock, writerLeases }: Pick<RunContext, "withLock" | "writerLeases">) {
  const locked = runLock(withLock);
  return (record: RunRecord): Effect.Effect<void, SubagentError> => {
    const { canonicalWriterCwd: canonicalCwd, writerPool: pool } = record;
    if (!canonicalCwd) return Effect.void;
    if (!pool)
      return Effect.fail(processError("prepare writer lease", "writer_pool_state_missing", `Subagent ${record.view.id} has no writer-pool preparation state.`));
    const cancelled = () => invalidRequest("start_cancelled", `Subagent ${record.view.id} lost writer-pool membership during startup.`);
    const attachedLocked = () => record.writerPool === pool && pool.members.has(record.view.id) && !record.stoppedByParent;
    const stillAttached = locked.sync(attachedLocked);
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const role = yield* locked.gen(function* () {
          if (!attachedLocked() || record.view.state === "stopping" || record.view.state === "stopped") return yield* cancelled();
          switch (pool.state) {
            case "pending":
              pool.claimPreparationLocked();
              return "owner" as const;
            case "preparing":
              return "wait" as const;
            case "held":
              return "ready" as const;
            case "failed":
              return yield* pool.preparationError ?? cancelled();
            case "releasing":
            case "quarantined":
              return yield* cancelled();
          }
          return Fn.absurd<never>(pool.state);
        });
        if (role === "wait") {
          yield* restore(Deferred.await(pool.preparationSettled));
          if (!(yield* restore(stillAttached))) return yield* cancelled();
          return undefined;
        }
        if (role === "ready") return undefined;

        let handedOff = false;
        const prepareOwner = Effect.gen(function* () {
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
            if (record.writerPool !== pool || !pool.adoptLeaseLocked(lease)) return false;
            handedOff = true;
            return true;
          });
          if (!attached) return yield* cancelled();
          const marked = yield* writerLeases
            .markSpawnStarted(lease)
            .pipe(Effect.mapError(({ message }) => processError("mark writer spawn started", "writer_lease_mark_failed", message)));
          yield* locked.sync(() => pool.completePreparationLocked(marked));
          if (!(yield* stillAttached)) return yield* cancelled();
          return undefined;
        });
        yield* restore(prepareOwner).pipe(
          Effect.onExit((exit) =>
            locked.sync(() => {
              if (pool.state !== "preparing") return;
              const error = Option.getOrElse(Exit.findErrorOption(exit), cancelled);
              pool.failPreparationLocked(error);
            }),
          ),
        );
        return undefined;
      }),
    );
  };
}

export type WriterPreparation = ReturnType<typeof writerSpawnPreparation>;
