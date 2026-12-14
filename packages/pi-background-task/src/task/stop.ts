import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Semaphore from "effect/Semaphore";
import * as Errors from "./errors.ts";
import { isActiveTaskState } from "./model.ts";
import * as Registry from "./registry.ts";
import { endGrace, planStop, type StopPlan, type StopRequest } from "./stop-state.ts";

interface StopOwner {
  readonly withLock: Semaphore.Semaphore["withPermit"];
  readonly checkCaller: Effect.Effect<void>;
  readonly findRecord: (id: string) => Effect.Effect<Registry.TaskRecord, Errors.BackgroundTaskNotFoundError>;
  readonly graceMs: () => number;
  readonly publish: () => void;
}

const dispatch = Effect.fnUntraced(function* (record: Registry.TaskRecord, { stop, action }: StopPlan) {
  const ready = yield* Deferred.await(record.handleReady).pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.catch(() => Effect.succeedNone),
  );
  if (Option.isNone(ready) || action === "join") return false;
  const terminate = (mode: "graceful" | "force") => Effect.suspend(() => record.liveHandle?.terminate(mode) ?? Effect.void);
  if (action === "grace") {
    yield* terminate("graceful");
    if (Option.isSome(yield* Deferred.await(record.completion).pipe(Effect.timeoutOption(Duration.millis(stop.graceMs))))) return false;
  }
  yield* terminate("force");
  return true;
});

export function taskStopper({ withLock, checkCaller, findRecord, graceMs, publish }: StopOwner) {
  const claim = Effect.fnUntraced(function* (id: string, request: StopRequest, reportsFinish: boolean) {
    const record = yield* findRecord(id);
    if (record.monitorFailure) return yield* record.monitorFailure;
    const ready = record.liveHandle;
    const exited = ready ? yield* ready.leaderExited : record.processEvidence._tag === "Exited";
    yield* checkCaller;
    if (!isActiveTaskState(record.snapshot.state)) {
      if (reportsFinish) Registry.claimFinishedNotice(record);
      return { terminal: record.snapshot };
    }
    if (request.source === "agent") record.claimNotice();
    const plan = planStop(record.stop, request, exited, graceMs());
    record.stop = plan.stop;
    record.snapshot = { ...record.snapshot, state: "stopping" };
    Registry.wakeTaskRecord(record);
    publish();
    return { record, plan, terminal: undefined };
  });

  // Register owner cleanup under the permit, not around the permit wait. Release
  // the claim before waiting for confirmation so a failed dispatch can be retried.
  const stopPhase = Effect.fnUntraced(function* (id: string, request: StopRequest, reportsFinish: boolean) {
    const prepared = yield* withLock(
      Effect.acquireRelease(claim(id, request, reportsFinish), (owned, exit) =>
        Effect.gen(function* () {
          if (owned.terminal) return;
          const { record, plan } = owned;
          if (plan.action === "grace")
            yield* withLock(
              Effect.sync(() => {
                record.stop = endGrace(plan.stop);
              }),
            );
          if ((plan.action === "grace" || plan.action === "force") && Exit.hasInterrupts(exit)) {
            // The monitor takes responsibility for a handle that arrives later.
            const handle = record.liveHandle;
            if (handle) yield* Effect.ignore(handle.terminate("force"));
          }
        }),
      ),
    );
    if (prepared.terminal) return prepared;
    const forced = yield* dispatch(prepared.record, prepared.plan).pipe(
      Effect.mapError(({ message }) => Errors.BackgroundTerminationError.make({ id, message })),
    );
    return { ...prepared, forced };
  }, Effect.scoped);

  return Effect.fn("BackgroundTaskService.stop")(function* (id: string, request: StopRequest, reportsFinish: boolean = false) {
    const phase = yield* stopPhase(id, request, reportsFinish);
    if (phase.terminal) return { snapshot: phase.terminal, alreadyFinished: true };
    const { record, plan, forced } = phase;
    const finalWait = yield* Deferred.await(record.completion).pipe(Effect.timeoutOption(Duration.millis(Math.max(5_000, plan.stop.graceMs + 5_000))));
    if (Option.isSome(finalWait)) return { snapshot: finalWait.value, alreadyFinished: false };
    return yield* Errors.BackgroundTerminationError.make({
      id,
      message: forced
        ? "Background process did not confirm exit after forced termination."
        : plan.action === "join"
          ? "Background process did not confirm exit after its stop grace period."
          : "Background process did not confirm exit; it had not finished starting.",
    });
  });
}
