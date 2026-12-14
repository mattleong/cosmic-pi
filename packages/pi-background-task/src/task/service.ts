import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { sanitizeDiagnosticError } from "pi-cosmic-core/security";
import { LocalProcess, type HostShellSettings } from "../boundary/local-process.ts";
import type { BackgroundTaskConfig } from "../config/schema.ts";
import { BackgroundTaskConfigStore } from "../config/store.ts";
import * as Errors from "./errors.ts";
import type * as Tasks from "./model.ts";
import { taskMonitor } from "./monitor.ts";
import { startTaskPublication } from "./publication.ts";
import { taskReads } from "./reads.ts";
import { taskStarter, TaskCallerSignal } from "./start.ts";
import * as Registry from "./registry.ts";
import { taskStopper } from "./stop.ts";
import type { StopRequest } from "./stop-state.ts";

export type BackgroundTaskFilter = "active" | "completed" | "all";

/** Who asked for a stop. The agent's own stops tell it the outcome, so they send no notice. */
export type StopRequester = "agent" | "user";

type ReadResult<A> = Effect.Effect<
  A,
  Errors.BackgroundTaskNotFoundError | Errors.InvalidBackgroundCommandError | Errors.BackgroundCursorAheadError | Errors.BackgroundTerminationError
>;

/**
 * Reads answer the agent: a finished state that `list`, `status`, `logs`, or `wait` reports, or that the agent's `stop` finds, claims the task's exit notice,
 * which is then never sent.
 */
export interface BackgroundTaskServiceContract {
  readonly start: (request: Tasks.StartBackgroundTask) => Effect.Effect<Tasks.BackgroundTaskStatus, Errors.BackgroundTaskError>;
  readonly list: (filter?: BackgroundTaskFilter) => Effect.Effect<ReadonlyArray<Tasks.BackgroundTaskStatus>>;
  readonly status: (id: string) => Effect.Effect<Tasks.BackgroundTaskStatus, Errors.BackgroundTaskNotFoundError>;
  readonly logs: (request: Tasks.ReadBackgroundLogs) => ReadResult<Tasks.BackgroundTaskLogs>;
  readonly wait: (request: Tasks.WaitForBackgroundTask) => ReadResult<Tasks.BackgroundTaskStatusWait>;
  /** An explicit stop, by the user unless stated; repeating it while stopping escalates to force. */
  readonly stop: (id: string, force?: boolean, requester?: StopRequester) => Effect.Effect<Tasks.BackgroundTaskStopResult, Errors.BackgroundTaskError>;
  /**
   * Explicitly stops every active task, escalating those already stopping. Returns the tasks it stopped, leaving out any that finished on their own before
   * their stop landed.
   */
  readonly stopAll: (force?: boolean, requester?: StopRequester) => Effect.Effect<ReadonlyArray<Tasks.BackgroundTaskStatus>, Errors.BackgroundTaskError>;
  readonly clear: Effect.Effect<number>;
}

export interface BackgroundTaskServiceOptions {
  readonly publish?: (projection: Tasks.BackgroundTaskProjection) => void;
  /** Delivers a finished task's notice to the agent; the host checks its own authority. */
  readonly notify?: (notice: Tasks.BackgroundTaskNotice) => void;
}

export { TaskCallerSignal } from "./start.ts";

const checkCaller = Effect.flatMap(TaskCallerSignal, (signal) => (signal?.aborted ? Effect.interrupt : Effect.void));

const SHUTDOWN_WARNING_CHARS = 500;

const makeService = Effect.fn("BackgroundTaskService.make")(function* (options: BackgroundTaskServiceOptions) {
  let config = yield* BackgroundTaskConfigStore;
  let hostShell: HostShellSettings | undefined;
  const processes = yield* LocalProcess;
  const path = yield* Path.Path;
  const ownerScope = yield* Effect.scope;
  const monitorScope = yield* Scope.fork(ownerScope);
  const lock = yield* Semaphore.make(1);
  const tasks: Registry.TaskRegistry = new Map();
  let admissionsClosed = false;

  // Claimants wait interruptibly and install release handlers before yielding the permit.
  const withLock = Semaphore.withPermit(lock);
  const update = <A>(change: () => A) => withLock(Effect.sync(change));
  const withCallerLock = <A>(read: () => A) => withLock(Effect.andThen(checkCaller, Effect.sync(read)));
  const findRecord = (id: string) =>
    Effect.suspend(() => {
      const record = tasks.get(id);
      return record ? Effect.succeed(record) : Effect.fail(Errors.backgroundTaskNotFound(id));
    });
  // A failing host publisher must not abort the registry transition that is publishing.
  const { publish, publishOutput } = yield* startTaskPublication(lock, () =>
    invokeHostCallback(() => options.publish?.(Registry.registryProjection(tasks)), undefined),
  );
  const configure = (next: BackgroundTaskConfig, shell: HostShellSettings) =>
    withCallerLock(() => {
      config = next;
      hostShell = shell;
      Registry.trimRetention(tasks, next.maxRetained);
      for (const record of tasks.values()) if (record.logs.evictOver(next.logBufferBytesPerTask)) Registry.refreshLogs(record);
      Registry.enforceRetainedLogBudget(tasks, next.totalLogBufferBytes);
      publish();
    });
  const { list, status, logs, wait, deliverDueNotice } = taskReads({
    tasks,
    withLock,
    checkCaller,
    findRecord,
    publish,
    maxWaitSeconds: () => config.maxWaitSeconds,
    notify: (notice) => {
      if (!admissionsClosed) invokeHostCallback(() => options.notify?.(notice), undefined);
    },
  });
  const settle = (record: Registry.TaskRecord, snapshot: Tasks.BackgroundTaskStatus) => {
    record.snapshot = snapshot;
    Registry.wakeTaskRecord(record);
    Deferred.doneUnsafe(record.completion, Effect.succeed(snapshot));
    Registry.trimRetention(tasks, config.maxRetained);
    deliverDueNotice(record);
    publish();
  };

  const requestStop = taskStopper({ withLock, checkCaller, findRecord, publish, graceMs: () => config.stopGraceMs });
  const monitor = taskMonitor({
    processes,
    withLock,
    publish,
    publishOutput,
    settle,
    logBufferBytes: () => config.logBufferBytesPerTask,
    enforceBudget: () => Registry.enforceRetainedLogBudget(tasks, config.totalLogBufferBytes),
    // A task can finish and be evicted before the timer acquires the lock. A failed
    // termination, unlike that benign miss, leaves an active process without a caller.
    timeout: (id) =>
      requestStop(id, { source: "timeout", force: false }).pipe(
        Effect.catchTags({
          BackgroundTaskNotFoundError: () => Effect.void,
          BackgroundTerminationError: () => Effect.logWarning("Background task timeout couldn't confirm process exit."),
        }),
        Effect.asVoid,
      ),
  });
  const start = taskStarter({
    path,
    tasks,
    withLock,
    publish,
    deliverDueNotice,
    monitorScope,
    monitor,
    settings: () => ({ config, hostShell, admissionsClosed }),
  });

  const stopAll = Effect.fn("BackgroundTaskService.stopAll")(function* (request: StopRequest) {
    const ids = yield* update(() => Arr.map(Registry.activeRecords(tasks), (record) => record.snapshot.id));
    // Every task gets its graceful signal at once, so the batch shares one grace window.
    const [settled, failures] = yield* Effect.partition(
      ids,
      (id) => requestStop(id, request).pipe(Effect.catchTag("BackgroundTaskNotFoundError", () => Effect.undefined)),
      { concurrency: "unbounded" },
    );
    if (failures.length > 0) {
      return yield* Errors.BackgroundTerminationError.make({
        id: Fn.pipe(
          failures,
          Arr.map(({ id }) => id),
          Arr.join(", "),
        ),
        message: Fn.pipe(
          failures,
          Arr.map(({ id, message }) => `${id}: ${message}`),
          Arr.join(" · "),
        ),
      });
    }
    return Arr.flatMap(settled, (result) => (result && !result.alreadyFinished ? [result.snapshot] : []));
  });
  const clear = withCallerLock(() => {
    const removed = Registry.trimRetention(tasks, 0);
    if (removed > 0) publish();
    return removed;
  });

  yield* Effect.addFinalizer(() =>
    update(() => {
      admissionsClosed = true;
    }).pipe(
      // Shutdown and tree navigation join stops already in their grace window.
      Effect.andThen(stopAll({ source: "shutdown", force: false })),
      Effect.catch((error) =>
        Effect.logWarning(
          `Background task shutdown couldn't confirm every process exited: ${sanitizeDiagnosticError(error.message, {
            maximumLength: SHUTDOWN_WARNING_CHARS,
          })}`,
        ),
      ),
    ),
  );

  return {
    start,
    list,
    status,
    logs,
    wait,
    stop: (id, force = false, requester = "user") => requestStop(id, { source: requester, force }, requester === "agent"),
    stopAll: (force = false, requester = "user") => stopAll({ source: requester, force }),
    clear,
    configure,
  } satisfies BackgroundTaskRuntimeService;
});

interface BackgroundTaskRuntimeService extends BackgroundTaskServiceContract {
  readonly configure: (config: BackgroundTaskConfig, shell: HostShellSettings) => Effect.Effect<void>;
}

export class BackgroundTaskService extends Context.Service<BackgroundTaskService, BackgroundTaskRuntimeService>()(
  "pi-background-task/task/service/BackgroundTaskService",
) {
  static readonly layer = (options: BackgroundTaskServiceOptions = {}) => Layer.effect(this, makeService(options));
}
