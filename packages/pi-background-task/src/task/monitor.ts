import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import type * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { utf8ByteLength } from "pi-cosmic-core/text";
import type { LocalProcessContract, LocalProcessError, LocalProcessRequest, LocalProcessOutput } from "../boundary/local-process.ts";
import type * as Tasks from "./model.ts";
import * as Registry from "./registry.ts";
import { runtimeClosed } from "./errors.ts";

interface MonitorOwner {
  readonly processes: LocalProcessContract;
  readonly withLock: Semaphore.Semaphore["withPermit"];
  readonly logBufferBytes: () => number;
  readonly enforceBudget: () => void;
  readonly publish: () => void;
  readonly publishOutput: Effect.Effect<void>;
  readonly settle: (record: Registry.TaskRecord, snapshot: Tasks.BackgroundTaskStatus) => void;
  readonly timeout: (id: string) => Effect.Effect<void>;
}

/** The monitor retains its admitted record, not a caller's signal or authority to look up other tasks. */
export function taskMonitor({ processes, withLock, logBufferBytes, enforceBudget, publish, publishOutput, settle, timeout }: MonitorOwner) {
  const update = <A>(change: () => A) => withLock(Effect.sync(change));
  const appendOutput = (record: Registry.TaskRecord, { stream, text, droppedBytes }: LocalProcessOutput) =>
    Effect.suspend(() => {
      let appended = false;
      return withLock(
        Effect.gen(function* () {
          const timestamp = yield* Clock.currentTimeMillis;
          // Lost output may have cut a sequence short; what follows starts fresh.
          if (droppedBytes > 0) for (const terminal of Rec.values(record.terminal)) terminal.outputLost();
          record.logs.addDropped(droppedBytes).append(stream, record.terminal[stream].write(text), timestamp, logBufferBytes());
          record.ingressDroppedObserved += droppedBytes;
          Registry.refreshLogs(record);
          appended = true;
          enforceBudget();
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

  return Effect.fn("BackgroundTaskService.monitor")(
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
        Stream.runForEach((event) => appendOutput(record, event)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("Background task output stopped recording after a reader failure."),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      if (timeoutSeconds !== undefined) {
        yield* Effect.sleep(Duration.seconds(timeoutSeconds)).pipe(Effect.andThen(timeout(record.snapshot.id)), Effect.forkScoped({ startImmediately: true }));
      }
      const exit = yield* handle.awaitExit;
      const drain = Fiber.await(outputFiber).pipe(Effect.timeoutOption("1 second"));
      if (Option.isNone(yield* drain)) {
        // A process outside the task's group can hold its pipes open. Output the reader hasn't
        // received, including the rest of a batch it already pulled, is counted as dropped and
        // skipped, so the reader only finishes an append already in progress; one still
        // unfinished when the reader is interrupted counts its text as dropped.
        yield* handle.abandonOutput;
        if (Option.isNone(yield* drain)) yield* Fiber.interrupt(outputFiber);
      }
      const endedAt = yield* Clock.currentTimeMillis;
      yield* update(() => {
        const unobservedDrops = Math.max(0, handle.droppedOutputBytes() - record.ingressDroppedObserved);
        record.logs.addDropped(unobservedDrops).finish(endedAt, logBufferBytes());
        enforceBudget();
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
              record.claimNotice();
              const endedAt = yield* Clock.currentTimeMillis;
              settle(record, { ...record.snapshot, state: "failed", endedAt, error: spawnError.message });
            }),
          ),
        ),
        Effect.onInterrupt(() => Deferred.fail(record.handleReady, runtimeClosed())),
      ),
  );
}
