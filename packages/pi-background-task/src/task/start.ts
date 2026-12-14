import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import { synchronousRandomToken } from "pi-cosmic-core/platform/native-crypto";
import type { HostShellSettings, LocalProcessRequest } from "../boundary/local-process.ts";
import type { BackgroundTaskConfig } from "../config/schema.ts";
import { normalizeStartRequest } from "./admission.ts";
import { BACKGROUND_LOG_BOUNDS } from "./bounds.ts";
import * as Errors from "./errors.ts";
import type * as Tasks from "./model.ts";
import { displayCommand } from "./redaction.ts";
import * as Registry from "./registry.ts";

/** The caller can retire while a masked start is still waiting for the admission lock. */
export const TaskCallerSignal = Context.Reference<AbortSignal | undefined>("pi-background-task/task/service/TaskCallerSignal", {
  defaultValue: () => undefined,
});

// Random IDs keep a model from predicting the next one before its start returns.
const freshTaskId = (tasks: Registry.TaskRegistry): string => {
  let id = `task-${synchronousRandomToken()}`;
  while (tasks.has(id)) id = `task-${synchronousRandomToken()}`;
  return id;
};

interface AdmissionOwner {
  readonly path: Path.Path;
  readonly tasks: Registry.TaskRegistry;
  readonly withLock: Semaphore.Semaphore["withPermit"];
  readonly settings: () => { config: BackgroundTaskConfig; hostShell: HostShellSettings | undefined; admissionsClosed: boolean };
  readonly publish: () => void;
  readonly deliverDueNotice: (record: Registry.TaskRecord) => void;
  readonly monitorScope: Scope.Scope;
  readonly monitor: (record: Registry.TaskRecord, launch: LocalProcessRequest, timeoutSeconds: number | undefined) => Effect.Effect<void>;
}

export function taskStarter({ path, tasks, withLock, settings, publish, deliverDueNotice, monitorScope, monitor }: AdmissionOwner) {
  return Effect.fn("BackgroundTaskService.start")(function* (request: Tasks.StartBackgroundTask) {
    const prepared = yield* normalizeStartRequest(request, path);
    const { command, cwd, notify, ...displayFields } = prepared;
    const signal = yield* TaskCallerSignal;
    // Once the row reserves capacity the monitor must take it, even if the caller retires.
    // The caller can abandon the ensuing wait for a handle without cancelling this transfer.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { record, launch } = yield* withLock(
          Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis;
            const { config, hostShell, admissionsClosed } = settings();
            if (signal?.aborted || admissionsClosed) return yield* Errors.runtimeClosed();
            if (!config.enabled) {
              return yield* Errors.BackgroundTasksDisabledError.make({ message: "Background tasks are disabled." });
            }
            if (Registry.activeRecords(tasks).length >= config.maxRunning) {
              return yield* Errors.BackgroundTaskCapacityError.make({
                limit: config.maxRunning,
                message: `Background task capacity reached (${config.maxRunning}).`,
              });
            }
            const id = freshTaskId(tasks);
            // The record keeps a display copy; the monitor runs the full prepared command.
            const created = new Registry.TaskRecord(
              { id, command: displayCommand(command), cwd, state: "starting", startedAt, logCursor: 0, droppedLogBytes: 0, ...displayFields },
              notify,
            );
            // A start can itself report a fast exit or a spawn failure. Delay delivery until
            // the caller reports it or abandons its handle wait.
            created.readers++;
            const launchSettings: LocalProcessRequest = {
              command,
              cwd,
              // Output still in flight is bounded separately from the retained logs.
              ingressBufferBytes: Math.max(
                BACKGROUND_LOG_BOUNDS.minIngressBytes,
                Math.min(config.logBufferBytesPerTask, BACKGROUND_LOG_BOUNDS.maxIngressBytes),
              ),
              ...(config.shellPath && { shellPath: config.shellPath }),
              ...(hostShell && { hostShell }),
            };
            tasks.set(id, created);
            publish();
            return { record: created, launch: launchSettings };
          }),
        );
        yield* monitor(record, launch, prepared.timeoutSeconds).pipe(
          Effect.provideService(TaskCallerSignal, undefined),
          Effect.forkIn(monitorScope, { startImmediately: true }),
        );
        const ready = yield* Effect.exit(restore(Deferred.await(record.handleReady)));
        const snapshot = yield* withLock(
          Effect.sync(() => {
            record.readers--;
            if (!Exit.hasInterrupts(ready) && !signal?.aborted) Registry.claimFinishedNotice(record);
            deliverDueNotice(record);
            return record.snapshot;
          }),
        );
        return yield* ready.pipe(
          Effect.as(snapshot),
          Effect.catchTag("LocalProcessError", (error) =>
            Effect.fail(
              error.reason === "cwd"
                ? Errors.InvalidBackgroundCwdError.make({ cwd, message: error.message })
                : Errors.BackgroundSpawnError.make({ message: error.message }),
            ),
          ),
        );
      }),
    );
  });
}
