import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Rec from "effect/Record";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { sanitizeDiagnosticError } from "pi-cosmic-core/security";
import { synchronousRandomToken } from "pi-cosmic-core/platform/native-crypto";
import { utf8ByteLength } from "pi-cosmic-core/text";
import { LocalProcess, type HostShellSettings, type LocalProcessError, type LocalProcessRequest, type LocalProcessHandle } from "../boundary/local-process.ts";
import type { BackgroundTaskConfig } from "../config/schema.ts";
import { BackgroundTaskConfigStore } from "../config/store.ts";
import { normalizeStartRequest, validateWaitRequest } from "./admission.ts";
import { BACKGROUND_LOG_BOUNDS, BACKGROUND_TASK_FIELD_BOUNDS } from "./bounds.ts";
import { displayCommand } from "./redaction.ts";
import * as Errors from "./errors.ts";
import * as Tasks from "./model.ts";
import { OutputMatcher } from "./output-match.ts";
import { startTaskPublication, monotonicMillis } from "./publication.ts";
import * as Registry from "./registry.ts";

export type BackgroundTaskFilter = "active" | "completed" | "all";

/** Who asked for a stop. The agent's own stops tell it the outcome, so they send no notice. */
export type StopRequester = "agent" | "user";

type ReadResult<A> = Effect.Effect<A, Errors.BackgroundTaskNotFoundError | Errors.InvalidBackgroundCommandError | Errors.BackgroundCursorAheadError>;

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

/** The caller can retire while a masked start is still waiting for the admission lock. */
export const TaskCallerSignal = Context.Reference<AbortSignal | undefined>("pi-background-task/task/service/TaskCallerSignal", {
  defaultValue: () => undefined,
});

const checkCaller = Effect.flatMap(TaskCallerSignal, (signal) => (signal?.aborted ? Effect.interrupt : Effect.void));

const SHUTDOWN_WARNING_CHARS = 500;

const readyHandle = Effect.fnUntraced(function* (record: Registry.TaskRecord) {
  const ready = yield* Deferred.poll(record.handleReady);
  return Option.isSome(ready) ? yield* Effect.orElseSucceed(ready.value, () => undefined) : undefined;
});

const recent = (record: Registry.TaskRecord) => Registry.readRecordLogs(record, { tailLines: BACKGROUND_LOG_BOUNDS.recentOutputLines });

const runtimeClosed = () => Errors.BackgroundRuntimeClosedError.make({ message: "Background task runtime is closed." });

/** Explicit stops escalate a stopping task to force; internal stops join its grace window. */
type StopRequest = StopRequester | "internal";

// Random IDs keep a model from predicting the next one before its start returns.
const freshTaskId = (tasks: Registry.TaskRegistry): string => {
  let id = `task-${synchronousRandomToken()}`;
  while (tasks.has(id)) id = `task-${synchronousRandomToken()}`;
  return id;
};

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

  // Every holder's critical section is synchronous apart from reading the clock: no holder
  // awaits another fiber, a process, or the host. Stop claims, start admission, and wait
  // registration wait for this lock with interruption masked, so that a claim and its handoff
  // can't be split; those waits stay brief only because every holder releases promptly.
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
      for (const record of tasks.values()) {
        if (!record.logs.evictOver(next.logBufferBytesPerTask)) continue;
        record.snapshot = { ...record.snapshot, ...Registry.logFields(record.logs) };
        Registry.wakeTaskRecord(record);
      }
      Registry.enforceRetainedLogBudget(tasks, next.totalLogBufferBytes);
      publish();
    });
  // A notice waits for the reads in progress, which may report the finish to the agent instead.
  // Shutdown and replacement close admission first, so a retiring runtime sends none.
  const deliverDueNotice = (record: Registry.TaskRecord) => {
    if (!record.noticeDue || record.readers > 0) return;
    record.noticeDue = false;
    if (record.noticeClaimed || admissionsClosed || !options.notify) return;
    const notice: Tasks.BackgroundTaskNotice = {
      task: record.snapshot,
      recent: recent(record),
      // A clear or retention trim may have removed the task while reads were in progress.
      retained: tasks.get(record.snapshot.id) === record,
    };
    invokeHostCallback(() => options.notify?.(notice), undefined);
  };
  const settle = (record: Registry.TaskRecord, snapshot: Tasks.BackgroundTaskStatus) => {
    record.snapshot = snapshot;
    Registry.wakeTaskRecord(record);
    Deferred.doneUnsafe(record.completion, Effect.succeed(snapshot));
    record.noticeDue = record.notify !== undefined && Tasks.notifiesOn(record.notify, snapshot);
    Registry.trimRetention(tasks, config.maxRetained);
    deliverDueNotice(record);
    publish();
  };
  const appendOutput = (record: Registry.TaskRecord, stream: Tasks.BackgroundLogStream, text: string, droppedBytes: number) =>
    Effect.suspend(() => {
      let appended = false;
      return withLock(
        Effect.gen(function* () {
          const timestamp = yield* Clock.currentTimeMillis;
          // Lost output may have cut a sequence short; what follows starts fresh.
          if (droppedBytes > 0) for (const terminal of Rec.values(record.terminal)) terminal.outputLost();
          record.logs.addDropped(droppedBytes).append(stream, record.terminal[stream].write(text), timestamp, config.logBufferBytesPerTask);
          record.ingressDroppedObserved += droppedBytes;
          record.snapshot = { ...record.snapshot, ...Registry.logFields(record.logs) };
          appended = true;
          Registry.wakeTaskRecord(record);
          Registry.enforceRetainedLogBudget(tasks, config.totalLogBufferBytes);
          yield* publishOutput;
        }),
      ).pipe(
        // The boundary already counts the event as delivered, so text an interrupted reader
        // received but never stored, as an abandoned reader's may be, is counted as dropped here.
        Effect.onInterrupt(() =>
          appended
            ? Effect.void
            : update(() => {
                record.logs.addDropped(utf8ByteLength(text));
                record.snapshot = { ...record.snapshot, ...Registry.logFields(record.logs) };
              }),
        ),
      );
    });

  const requestStop = Effect.fn("BackgroundTaskService.stop")(function* (
    id: string,
    force: boolean,
    request: StopRequest,
    outcome: "stopped" | "timed_out" = "stopped",
    reportsFinish = false,
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const prepared = yield* withLock(
          Effect.gen(function* () {
            const record = yield* findRecord(id);
            const ready = yield* readyHandle(record);
            const exited = ready ? yield* ready.leaderExited : false;
            yield* checkCaller;
            const stopGraceMs = record.stopGraceMs ?? config.stopGraceMs;
            if (!Tasks.isActiveTaskState(record.snapshot.state)) {
              // The agent's stop result says the task had already finished.
              if (reportsFinish) Registry.claimFinishedNotice(record);
              return { record, owner: false, joins: false, terminal: record.snapshot, stopGraceMs };
            }
            if (request === "agent") record.noticeClaimed = true;
            const owner = record.snapshot.state !== "stopping";
            const joins = !owner && !force && request === "internal" && record.graceWindowOpen;
            if (owner) {
              record.stopGraceMs = stopGraceMs;
              record.graceWindowOpen = !force;
            }
            // A request that lands after the command exited on its own keeps that exit's outcome.
            if (!exited) record.terminalOutcome ??= outcome;
            record.snapshot = { ...record.snapshot, state: "stopping" };
            Registry.wakeTaskRecord(record);
            publish();
            return { record, owner, joins, terminal: undefined, stopGraceMs };
          }),
        );
        if (prepared.terminal) return { snapshot: prepared.terminal, alreadyFinished: true };
        const { record, owner, joins, stopGraceMs } = prepared;
        let forced = false;
        const terminate = (handle: LocalProcessHandle, mode: "graceful" | "force") =>
          Effect.suspend(() => {
            if (mode === "force") forced = true;
            return handle.terminate(mode);
          }).pipe(Effect.mapError((error) => Errors.BackgroundTerminationError.make({ id, message: error.message })));
        const stopPhase = Effect.gen(function* () {
          const handle = yield* Deferred.await(record.handleReady).pipe(
            Effect.timeoutOption("5 seconds"),
            Effect.catch(() => Effect.succeedNone),
          );
          if (Option.isNone(handle) || joins) return;
          // Only the first stop owns the grace window; repeated explicit stops escalate.
          if (force || !owner) yield* terminate(handle.value, "force");
          else {
            yield* terminate(handle.value, "graceful");
            const settled = yield* Deferred.await(record.completion).pipe(Effect.timeoutOption(Duration.millis(stopGraceMs)));
            if (Option.isNone(settled)) yield* terminate(handle.value, "force");
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (owner) record.graceWindowOpen = false;
            }),
          ),
        );
        yield* restore(stopPhase).pipe(
          Effect.onInterrupt(() =>
            owner ? Effect.flatMap(readyHandle(record), (handle) => (handle ? Effect.ignore(handle.terminate("force")) : Effect.void)) : Effect.void,
          ),
        );

        const finalWait = yield* restore(Deferred.await(record.completion).pipe(Effect.timeoutOption(Duration.millis(Math.max(5_000, stopGraceMs + 5_000)))));
        if (Option.isSome(finalWait)) return { snapshot: finalWait.value, alreadyFinished: false };
        return yield* Errors.BackgroundTerminationError.make({
          id,
          message: forced
            ? "Background process did not confirm exit after forced termination."
            : joins
              ? "Background process did not confirm exit after its stop grace period."
              : "Background process did not confirm exit; it had not finished starting.",
        });
      }),
    );
  });

  const monitor = Effect.fn("BackgroundTaskService.monitor")(
    function* (record: Registry.TaskRecord, launch: LocalProcessRequest, timeoutSeconds: number | undefined) {
      const handle = yield* processes.spawn(launch);
      const stopRequested = yield* update(() => {
        const stopping = record.snapshot.state === "stopping";
        record.snapshot = { ...record.snapshot, state: stopping ? "stopping" : "running", pid: handle.pid };
        Deferred.doneUnsafe(record.handleReady, Effect.succeed(handle));
        Registry.wakeTaskRecord(record);
        publish();
        return stopping;
      });
      if (stopRequested) yield* handle.terminate("force").pipe(Effect.ignore);
      const outputFiber = yield* handle.output.pipe(
        Stream.runForEach((event) => appendOutput(record, event.stream, event.text, event.droppedBytes)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("Background task output stopped recording after a reader failure."),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      if (timeoutSeconds !== undefined) {
        yield* Effect.sleep(Duration.seconds(timeoutSeconds)).pipe(
          Effect.andThen(requestStop(record.snapshot.id, false, "internal", "timed_out")),
          Effect.ignore,
          Effect.forkScoped({ startImmediately: true }),
        );
      }
      const exit = yield* handle.awaitExit;
      const drained = yield* Fiber.await(outputFiber).pipe(Effect.timeoutOption("1 second"));
      if (Option.isNone(drained)) {
        // A process outside the task's group can hold its pipes open. Output the reader hasn't
        // received, including the rest of a batch it already pulled, is counted as dropped and
        // skipped, so the reader only finishes an append already in progress; one still
        // unfinished when the reader is interrupted counts its text as dropped.
        yield* handle.abandonOutput;
        const finished = yield* Fiber.await(outputFiber).pipe(Effect.timeoutOption("1 second"));
        if (Option.isNone(finished)) yield* Fiber.interrupt(outputFiber);
      }
      const endedAt = yield* Clock.currentTimeMillis;
      yield* update(() => {
        const unobservedDrops = Math.max(0, handle.droppedOutputBytes() - record.ingressDroppedObserved);
        record.logs.addDropped(unobservedDrops).finish(endedAt, config.logBufferBytesPerTask);
        record.ingressDroppedObserved += unobservedDrops;
        Registry.enforceRetainedLogBudget(tasks, config.totalLogBufferBytes);
        settle(record, Registry.completedSnapshot(record, exit, endedAt));
      });
    },
    Effect.scoped,
    (effect, record) =>
      effect.pipe(
        Effect.catch((spawnError: LocalProcessError) =>
          withLock(
            Effect.gen(function* () {
              Deferred.doneUnsafe(record.handleReady, Effect.fail(spawnError));
              // The start that is waiting for this task reports the failure.
              record.noticeClaimed = true;
              const endedAt = yield* Clock.currentTimeMillis;
              settle(record, { ...record.snapshot, state: "failed", endedAt, error: spawnError.message });
            }),
          ),
        ),
        Effect.onInterrupt(() => Deferred.fail(record.handleReady, runtimeClosed())),
      ),
  );

  const start = Effect.fn("BackgroundTaskService.start")(function* (request: Tasks.StartBackgroundTask) {
    const prepared = yield* normalizeStartRequest(request, path);
    const { command, cwd, notify, ...displayFields } = prepared;
    const signal = yield* TaskCallerSignal;
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { record, launch } = yield* withLock(
          Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis;
            if (signal?.aborted || admissionsClosed) return yield* runtimeClosed();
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
            const created = Registry.taskRecord(
              { id, command: displayCommand(command), cwd, state: "starting", startedAt, logCursor: 0, droppedLogBytes: 0, ...displayFields },
              notify,
            );
            tasks.set(id, created);
            publish();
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
            return { record: created, launch: launchSettings };
          }),
        );
        yield* monitor(record, launch, prepared.timeoutSeconds).pipe(
          Effect.provideService(TaskCallerSignal, undefined),
          Effect.forkIn(monitorScope, { startImmediately: true }),
        );
        return yield* restore(Deferred.await(record.handleReady)).pipe(
          Effect.andThen(Effect.sync(() => record.snapshot)),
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

  const list: BackgroundTaskServiceContract["list"] = (filter = "all") =>
    withCallerLock(() =>
      Tasks.sortTasksByActivity(
        Arr.flatMap([...tasks.values()], (record) => {
          const { snapshot } = record;
          if (filter !== "all" && Tasks.isActiveTaskState(snapshot.state) !== (filter === "active")) return [];
          Registry.claimFinishedNotice(record);
          return [snapshot];
        }),
      ),
    );

  const status: BackgroundTaskServiceContract["status"] = (id) =>
    withLock(
      findRecord(id).pipe(
        Effect.tap(() => checkCaller),
        Effect.map((record) => {
          Registry.claimFinishedNotice(record);
          return record.snapshot;
        }),
      ),
    );

  /**
   * Log reads and waits own the same claim on the exit notice. Prepare the inspection under the registry lock (so cursor and retained-output evidence agree),
   * then keep the reader registered across sleeps. A successful inspection claims a finish before releasing the lock.
   */
  const read = Effect.fn("BackgroundTaskService.read")(function* <A>(
    request: Tasks.ReadBackgroundLogs | Tasks.WaitForBackgroundTask,
    until: Tasks.WaitForBackgroundTask["until"] | undefined,
    prepare: (record: Registry.TaskRecord, limit: number) => (expired: boolean) => A | undefined,
  ) {
    const { id, afterCursor, waitSeconds } = request;
    const { record, limit } = yield* withLock(
      Effect.map(findRecord(id), (found) => {
        const cap = config.maxWaitSeconds;
        return { record: found, limit: Math.min(waitSeconds ?? (until ? cap : 0), cap) };
      }),
    );
    const inspect = yield* withLock(
      Effect.suspend(() => {
        const latest = record.logs.latestCursor;
        return afterCursor !== undefined && !(afterCursor <= latest)
          ? Effect.fail(Errors.afterCursorAhead(id, afterCursor, latest))
          : Effect.succeed(prepare(record, limit));
      }),
    );
    const reader = (delta: 1 | -1) =>
      update(() => {
        record.readers += delta;
        if (delta < 0) deliverDueNotice(record);
        if (until) {
          record.awaiters += delta;
          publish();
        }
      });
    yield* Effect.acquireRelease(reader(1), () => reader(-1));
    const deadline = (yield* monotonicMillis) + limit * 1_000;
    while (true) {
      const expired = (yield* monotonicMillis) >= deadline;
      const poll = yield* withCallerLock(() => {
        const value = inspect(expired);
        if (value !== undefined) {
          Registry.claimFinishedNotice(record);
          return { value };
        }
        return { change: until === "exit" ? Deferred.await(record.completion) : Deferred.await(record.wake) };
      });
      if ("value" in poll) return poll.value;
      const remaining = Math.max(0, deadline - (yield* monotonicMillis));
      yield* poll.change.pipe(Effect.timeoutOption(Duration.millis(remaining)));
    }
  }, Effect.scoped);

  const logs = (request: Tasks.ReadBackgroundLogs) =>
    read(request, undefined, (record) => {
      const window =
        request.tailLines === undefined ? request : { ...request, tailLines: Math.min(request.tailLines, BACKGROUND_TASK_FIELD_BOUNDS.maxTailLines) };
      return (expired): Tasks.BackgroundTaskLogs | undefined => {
        const slice = Registry.readRecordLogs(record, window);
        if (!expired && slice.events.length === 0 && Tasks.isActiveTaskState(slice.state)) return undefined;
        const { name, command } = record.snapshot;
        const task = Object.freeze({ ...(name !== undefined && { name }), command });
        return Object.freeze({ ...slice, task });
      };
    });

  const wait = Effect.fn("BackgroundTaskService.wait")(function* (request: Tasks.WaitForBackgroundTask) {
    yield* validateWaitRequest(request, request.waitSeconds ?? 0);
    return yield* read(request, request.until, (record, appliedWaitSeconds) => {
      // A cursorless output wait asks only for retained output, excluding even the gap just
      // before it. Earlier line endings determine how to show the start of a matched line.
      const { logs: buffer } = record;
      const afterCursor = request.afterCursor ?? (request.until === "output" ? buffer.earliestCursor : 0);
      const matcher = new OutputMatcher(request.contains ?? [], {
        afterCursor,
        linesEnded: buffer.linesEndedAt(afterCursor),
        ...(request.afterCursor === undefined && afterCursor > 0 && { ignoredGapBytes: buffer.oldestEvent?.droppedBefore ?? 0 }),
      });
      return (expired): Tasks.BackgroundTaskStatusWait | undefined => {
        const { snapshot } = record;
        const slice = Registry.readRecordLogs(record, { afterCursor: matcher.afterCursor });
        const match = matcher.match(slice);
        const active = Tasks.isActiveTaskState(snapshot.state);
        if (!match && active && !expired) return undefined;
        const { skipped } = matcher;
        return {
          id: snapshot.id,
          outcome: match ? "matched" : active ? "timeout" : "completed",
          snapshot,
          ...Struct.pick(slice, ["nextCursor", "earliestAvailableCursor", "droppedBytes"]),
          ...(skipped && { skipped }),
          ...(match && { matchCursor: match.cursor, matchedText: match.text, matchedLine: match.line }),
          appliedWaitSeconds,
          recent: recent(record),
        };
      };
    });
  });

  const stopAll = Effect.fn("BackgroundTaskService.stopAll")(function* (force: boolean, request: StopRequest) {
    const ids = yield* update(() => Arr.map(Registry.activeRecords(tasks), (record) => record.snapshot.id));
    // Every task gets its graceful signal at once, so the batch shares one grace window.
    const [settled, failures] = yield* Effect.partition(
      ids,
      (id) => requestStop(id, force, request).pipe(Effect.catchTag("BackgroundTaskNotFoundError", () => Effect.undefined)),
      { concurrency: "unbounded" },
    );
    if (failures.length > 0) {
      return yield* Errors.BackgroundTerminationError.make({
        id: Arr.join(
          Arr.map(failures, (failure) => failure.id),
          ", ",
        ),
        message: Arr.join(
          Arr.map(failures, (failure) => `${failure.id}: ${failure.message}`),
          " · ",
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

  const service: BackgroundTaskServiceContract = {
    start,
    list,
    status,
    logs,
    wait,
    stop: (id, force = false, requester = "user") => requestStop(id, force, requester, "stopped", requester === "agent"),
    stopAll: (force = false, requester = "user") => stopAll(force, requester),
    clear,
  };

  yield* Effect.addFinalizer(() =>
    update(() => {
      admissionsClosed = true;
    }).pipe(
      // Shutdown and tree navigation join stops already in their grace window.
      Effect.andThen(stopAll(false, "internal")),
      Effect.catch((error) =>
        Effect.logWarning(
          `Background task shutdown couldn't confirm every process exited: ${sanitizeDiagnosticError(error.message, {
            maximumLength: SHUTDOWN_WARNING_CHARS,
          })}`,
        ),
      ),
    ),
  );

  return { ...service, configure };
});

interface BackgroundTaskRuntimeService extends BackgroundTaskServiceContract {
  readonly configure: (config: BackgroundTaskConfig, shell: HostShellSettings) => Effect.Effect<void>;
}

export class BackgroundTaskService extends Context.Service<BackgroundTaskService, BackgroundTaskRuntimeService>()(
  "pi-background-task/task/service/BackgroundTaskService",
) {
  static readonly layer = (options: BackgroundTaskServiceOptions = {}) => Layer.effect(this, makeService(options));
}
