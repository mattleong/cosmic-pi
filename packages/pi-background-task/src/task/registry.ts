import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { outputFailureLine } from "pi-cosmic-core/platform/process-diagnostics";
import type { LocalProcessError, LocalProcessExit, LocalProcessHandle } from "../boundary/local-process.ts";
import { type BackgroundRuntimeClosedError, type BackgroundSpawnError, BackgroundTerminationError } from "./errors.ts";
import { LogBuffer, ownedText, readLogBuffer } from "./log-buffer.ts";
import { lastLines } from "./log-text.ts";
import { redactedLogOutput } from "./redaction.ts";
import * as Tasks from "./model.ts";
import type { StopState } from "./stop-state.ts";
import { TerminalTextNormalizer } from "./terminal-text.ts";

export type ProcessEvidence =
  | { readonly _tag: "Acquiring" }
  | { readonly _tag: "Acquired"; readonly handle: LocalProcessHandle }
  | { readonly _tag: "Exited"; readonly exit: LocalProcessExit }
  | { readonly _tag: "Lost"; readonly failure: BackgroundTerminationError };

/** Losing observation can revoke a handle, never invalidate a confirmed exit. */
export const monitorStopped = (evidence: ProcessEvidence, id: string): ProcessEvidence =>
  evidence._tag === "Acquired"
    ? { _tag: "Lost", failure: BackgroundTerminationError.make({ id, message: "Background task monitoring stopped. Process cleanup is unconfirmed." }) }
    : evidence;

export class TaskRecord {
  snapshot: Tasks.BackgroundTaskStatus;
  readonly logs = new LogBuffer();
  /** Per-stream intake state; escape sequences split across writes stay with their stream. */
  readonly terminal = { stdout: new TerminalTextNormalizer(), stderr: new TerminalTextNormalizer() } as const;
  wake = Deferred.makeUnsafe<void>();
  readonly completion = Deferred.makeUnsafe<Tasks.BackgroundTaskStatus, BackgroundTerminationError>();
  /** Only the monitor advances this evidence, independently of stop requests and publication. */
  processEvidence: ProcessEvidence = { _tag: "Acquiring" };
  get liveHandle() {
    return this.processEvidence._tag === "Acquired" ? this.processEvidence.handle : undefined;
  }
  get monitorFailure() {
    return this.processEvidence._tag === "Lost" ? this.processEvidence.failure : undefined;
  }
  readonly handleReady = Deferred.makeUnsafe<void, LocalProcessError | BackgroundRuntimeClosedError | BackgroundSpawnError | BackgroundTerminationError>();
  stop?: StopState;
  ingressDroppedObserved = 0;
  awaiters = 0;
  /** Which finish should notify the agent. Cleared when claimed, whether by a read, a stop, or delivery. */
  #notify: Tasks.BackgroundTaskNotifyFilter | undefined;
  /** Starts, waits and log reads in progress, which may report the finish themselves. */
  readers = 0;

  constructor(snapshot: Tasks.BackgroundTaskStatus, notify?: Tasks.BackgroundTaskNotifyFilter) {
    this.snapshot = snapshot;
    this.#notify = notify;
  }

  /** A tool response already covers this outcome, even if the process has not finished yet. */
  claimNotice(): void {
    this.#notify = undefined;
  }

  /** Only settlement or the last reader may claim delivery. Consume the claim before calling the host. */
  takeDueNotice(): boolean {
    if (this.monitorFailure || !this.#notify || this.readers > 0 || !Deferred.isDoneUnsafe(this.completion)) return false;
    const due = Tasks.notifiesOn(this.#notify, this.snapshot);
    this.claimNotice();
    return due;
  }
}

export type TaskRegistry = Map<string, TaskRecord>;

/** A finished state that a tool result reports answers the agent, so it claims the notice. */
export const claimFinishedNotice = (record: TaskRecord) => {
  if (!Tasks.isActiveTaskState(record.snapshot.state)) record.claimNotice();
  return record.snapshot;
};

export const logFields = (logs: LogBuffer) => ({ logCursor: logs.latestCursor, droppedLogBytes: logs.droppedBytes });

export const wakeTaskRecord = (record: TaskRecord) => {
  const current = record.wake;
  record.wake = Deferred.makeUnsafe<void>();
  Deferred.doneUnsafe(current, Effect.void);
};

export const refreshLogs = (record: TaskRecord) => {
  record.snapshot = { ...record.snapshot, ...logFields(record.logs) };
  wakeTaskRecord(record);
};

/** Reads a record's log buffer as a slice of its own task, in the state the record is in now. */
export const readRecordLogs = (record: TaskRecord, options: { readonly afterCursor?: number; readonly tailLines?: number }): Tasks.BackgroundLogSlice =>
  readLogBuffer(record.snapshot.id, record.logs, record.snapshot.state, options);

const FAILURE_LINES = 200;

const recentOutputLines = (record: TaskRecord): string[] => {
  const output = redactedLogOutput(record.logs.tail(FAILURE_LINES).events);
  return Str.split(lastLines(output, FAILURE_LINES), "\n");
};

export const completedSnapshot = (record: TaskRecord, exit: LocalProcessExit, endedAt: number): Tasks.BackgroundTaskStatus => {
  const state = record.stop?.outcome ?? (exit.exitCode !== 0 ? "failed" : "exited");
  // The cause outlives the output it was read from, so it keeps its own copy.
  const cause = state === "failed" ? outputFailureLine(recentOutputLines(record)) : undefined;
  const failureCause = cause && ownedText(cause);
  return {
    ...record.snapshot,
    state,
    endedAt,
    exitCode: exit.exitCode,
    ...(exit.signal && { signal: exit.signal }),
    ...(failureCause && { failureCause }),
    ...logFields(record.logs),
  };
};

export const activeRecords = (tasks: TaskRegistry): TaskRecord[] => Arr.filter([...tasks.values()], (record) => Tasks.isActiveTaskState(record.snapshot.state));

export const registryProjection = (tasks: TaskRegistry): Tasks.BackgroundTaskProjection => {
  const views = Arr.map([...tasks.values()], ({ snapshot, logs, awaiters }) => Object.freeze({ ...snapshot, logs: logs.events, awaited: awaiters > 0 }));
  return Object.freeze({ tasks: Object.freeze(Tasks.sortTasksByActivity(views)) });
};

/**
 * The record holding the oldest retained event, earliest in the registry on ties, and whether a fresh scan would still choose it once its oldest event has the
 * given timestamp.
 */
const oldestLogOwner = (tasks: TaskRegistry) => {
  let owner: TaskRecord | undefined;
  let ownerAt = Number.POSITIVE_INFINITY;
  let nextAt = Number.POSITIVE_INFINITY;
  let nextFollows = false;
  for (const record of tasks.values()) {
    const at = record.logs.oldestEvent?.timestamp;
    if (at === undefined) continue;
    if (at < ownerAt) {
      nextAt = ownerAt;
      nextFollows = false;
      owner = record;
      ownerAt = at;
    } else if (at < nextAt) {
      nextAt = at;
      nextFollows = true;
    }
  }
  return owner && { owner, stillOldest: (at: number) => at < nextAt || (at === nextAt && nextFollows) };
};

export const enforceRetainedLogBudget = (tasks: TaskRegistry, budget: number) => {
  let total = 0;
  for (const record of tasks.values()) total += record.logs.chargedBytes;
  const trimmed = new Set<TaskRecord>();
  while (total > budget) {
    const oldest = oldestLogOwner(tasks);
    if (!oldest) break;
    const { logs } = oldest.owner;
    trimmed.add(oldest.owner);
    do {
      const before = logs.chargedBytes;
      logs.dropOldest();
      total -= before - logs.chargedBytes;
    } while (total > budget && logs.oldestEvent !== undefined && oldest.stillOldest(logs.oldestEvent.timestamp));
  }
  // Each trimmed record publishes its final log fields and wakes its readers once.
  for (const record of trimmed) refreshLogs(record);
};

export const trimRetention = (tasks: TaskRegistry, maxRetained: number) => {
  const completed = Arr.sortWith(
    Arr.filter([...tasks.values()], (record) => !Tasks.isActiveTaskState(record.snapshot.state)),
    (record: TaskRecord) => record.snapshot.endedAt ?? 0,
    Order.Number,
  );
  const evicted = completed.slice(0, Math.max(0, completed.length - maxRetained));
  for (const record of evicted) tasks.delete(record.snapshot.id);
  return evicted.length;
};
