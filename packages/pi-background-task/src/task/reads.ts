import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import { validateWaitRequest } from "./admission.ts";
import { BACKGROUND_LOG_BOUNDS, BACKGROUND_TASK_FIELD_BOUNDS } from "./bounds.ts";
import * as Errors from "./errors.ts";
import * as Tasks from "./model.ts";
import { OutputMatcher } from "./output-match.ts";
import { monotonicMillis } from "./publication.ts";
import * as Registry from "./registry.ts";
import type { BackgroundTaskServiceContract } from "./service.ts";

const recent = (record: Registry.TaskRecord) => Registry.readRecordLogs(record, { tailLines: BACKGROUND_LOG_BOUNDS.recentOutputLines });

interface ReadOwner {
  readonly tasks: ReadonlyMap<string, Registry.TaskRecord>;
  readonly withLock: Semaphore.Semaphore["withPermit"];
  readonly checkCaller: Effect.Effect<void>;
  readonly findRecord: (id: string) => Effect.Effect<Registry.TaskRecord, Errors.BackgroundTaskNotFoundError>;
  readonly maxWaitSeconds: () => number;
  readonly publish: () => void;
  readonly notify: (notice: Tasks.BackgroundTaskNotice) => void;
}

export function taskReads({ tasks, withLock, checkCaller, findRecord, maxWaitSeconds, publish, notify }: ReadOwner) {
  const withCallerLock = <A>(read: () => A) => withLock(Effect.andThen(checkCaller, Effect.sync(read)));
  // A notice waits for the reads in progress, which may report the finish to the agent instead.
  const deliverDueNotice = (record: Registry.TaskRecord) => {
    if (!record.takeDueNotice()) return;
    const { snapshot: task } = record;
    // A clear or retention trim may have removed the task while reads were in progress.
    notify({ task, recent: recent(record), retained: tasks.get(task.id) === record });
  };

  const list: BackgroundTaskServiceContract["list"] = (filter = "all") =>
    withCallerLock(() => {
      const visible = Arr.filter(tasks.values(), ({ snapshot }) => filter === "all" || Tasks.isActiveTaskState(snapshot.state) === (filter === "active"));
      return Tasks.sortTasksByActivity(Arr.map(visible, Registry.claimFinishedNotice));
    });

  const status: BackgroundTaskServiceContract["status"] = (id) =>
    withLock(
      findRecord(id).pipe(
        Effect.tap(() => checkCaller),
        Effect.map(Registry.claimFinishedNotice),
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
    const reader = (record: Registry.TaskRecord, delta: 1 | -1) => {
      record.readers += delta;
      if (delta < 0) deliverDueNotice(record);
      if (until) {
        record.awaiters += delta;
        publish();
      }
    };
    // Lookup, cursor validation and registration are one claim. Settlement can't deliver
    // between capturing an active record and registering the read that could report its exit.
    const claim = yield* withLock(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const record = yield* findRecord(id);
          yield* checkCaller;
          const latest = record.logs.latestCursor;
          if (afterCursor !== undefined && !(afterCursor <= latest)) return yield* Errors.afterCursorAhead(id, afterCursor, latest);
          const cap = maxWaitSeconds();
          const limit = Math.min(waitSeconds ?? (until ? cap : 0), cap);
          const inspect = prepare(record, limit);
          reader(record, 1);
          return { record, limit, inspect };
        }),
        ({ record }) => withLock(Effect.sync(() => reader(record, -1))),
      ),
    );
    const deadline = (yield* monotonicMillis) + claim.limit * 1_000;
    while (true) {
      const expired = (yield* monotonicMillis) >= deadline;
      const poll = yield* withCallerLock(() => {
        const { record, inspect } = claim;
        const value = inspect(expired);
        if (value !== undefined) {
          Registry.claimFinishedNotice(record);
          return { value };
        }
        if (record.monitorFailure) return { failure: record.monitorFailure };
        return { change: until === "exit" ? Deferred.await(record.completion) : Deferred.await(record.wake) };
      });
      if ("value" in poll) return poll.value;
      if ("failure" in poll) return yield* poll.failure;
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

  return { list, status, logs, wait, deliverDueNotice };
}
