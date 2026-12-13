import { closeOpenToolSessionEvents } from "./session-events.ts";
import { initialCleanup, oweCleanup, type CleanupState } from "./cleanup-state.ts";
import type { SessionUsageLedger } from "./session-usage.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import type * as Fiber from "effect/Fiber";
import type { BackendAssistantTerminal, BackendDriver, BackendHandle, BackendLaunchRequest, BackendStartupState } from "../backend/model.ts";
import type { CanonicalWriterCwd, WriterLeaseContract } from "../boundary/writer-lease.ts";
import type { GuidedText, SubagentError, SubagentNotFoundError } from "./errors.ts";
import * as Runs from "./model.ts";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import type { CapturedOutputText } from "./state.ts";
import { runWarningFields, type RunWarningSlots } from "./warnings.ts";
import type { WriterPoolEntry, WriterPools } from "./writer-pool.ts";

export type CommitView = <A>(record: RunRecord, change: () => A) => Effect.Effect<A | undefined>;
export type WithRunLock = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/** Runs the entire transition, including the first read and any publication, under the run lock. */
export const runLock = (withLock: WithRunLock) => ({
  sync: <A>(read: () => A) => withLock(Effect.sync(read)),
  gen: <Eff extends Effect.Effect<unknown, unknown, unknown>, A>(body: () => Generator<Eff, A, never>) => withLock(Effect.gen(body)),
});

/** Wait outside the tree lock, then recheck in the same hold as the dependent operation. */
export const afterPendingReport =
  (withLock: WithRunLock, pendingLocked: () => Deferred.Deferred<void> | undefined): WithRunLock =>
  (effect) =>
    Effect.gen(function* () {
      while (true) {
        const result = yield* withLock(
          Effect.gen(function* () {
            const pending = pendingLocked();
            if (pending) return { pending };
            return { value: yield* effect };
          }),
        );
        if (!result.pending) return result.value;
        yield* Deferred.await(result.pending);
      }
    });

export const reportBarrier = (withLock: WithRunLock, records: ReadonlyMap<string, RunRecord>) => (target: string | RunRecord) => {
  const use = afterPendingReport(withLock, () => (Predicate.isString(target) ? records.get(target)?.reportPending : target.reportPending));
  return { ...runLock(use), use };
};

export interface RunContext {
  readonly afterReport: ReturnType<typeof reportBarrier>;
  readonly commitView: CommitView;
  readonly ownerScope: Scope.Scope;
  readonly withLock: WithRunLock;
  readonly publish: Effect.Effect<void>;
  readonly records: ReadonlyMap<string, RunRecord>;
  readonly writerPools: WriterPools;
  readonly writerLeases: WriterLeaseContract;
  readonly requireRecord: (id: string) => Effect.Effect<RunRecord, SubagentNotFoundError>;
  /** Tells every active run who shares its working directory now. */
  readonly sendPeerNotices: Effect.Effect<void>;
  readonly allocateAssignmentAttemptToken: () => string;
  readonly sessionUsage: SessionUsageLedger;
}

export type PendingInitializationSettlement = Readonly<{ state: "completed" | "failed" | "stopped"; error?: string | GuidedText | undefined }>;

/** A backend initialization in progress; settlements that arrive meanwhile wait for it. */
export interface RunInitialization {
  readonly settled: Deferred.Deferred<void>;
  pendingSettlement?: PendingInitializationSettlement | undefined;
}

export const isInactiveRunRecord = (record: RunRecord): boolean =>
  record.stoppedByParent || record.view.state === "stopping" || Runs.isTerminalRunState(record.view.state);

/** Whether a stop claimed the run, so a start or respawn in progress must not attach to it. */
export const isStopClaimedRunRecord = (record: RunRecord): boolean =>
  record.stoppedByParent || record.view.state === "stopping" || record.view.state === "stopped";

export type { CompletionGenerationRecord } from "./model.ts";

interface AssignmentState {
  readonly epoch: number;
  phase: "preparing" | "issuing" | "running" | "reported";
  readonly attemptToken: string;
  startedObserved: boolean;
  outcomeUncertain: boolean;
  pendingRunSettled: false | { readonly terminal?: BackendAssistantTerminal | undefined };
}

/** A snapshot adds these fields from the record, so each is written once. */
type DerivedViewField = "name" | "assignmentEpoch" | keyof ReturnType<typeof runWarningFields>;

/** The view a record stores; `snapshotRun` adds the derived fields. */
export type StoredRunView = Omit<Runs.SubagentRunView, DerivedViewField>;

export interface RunRecord {
  readonly scriptOrigin: boolean;
  view: StoredRunView;
  scope: Scope.Closeable;
  /** The session backend registry, shared by all candidates. */
  readonly driver: BackendDriver;
  /** The next spawn's request, with the current session's resume token once it started. */
  launch: BackendLaunchRequest;
  /** Latest native parent facts admitted through this run's authenticated Pi channel. */
  parentContext?: Runs.SubagentParentContext | undefined;
  process?: BackendHandle | undefined;
  backendSpawnAttempt?: { readonly scope: Scope.Closeable; readonly settled: Deferred.Deferred<void> } | undefined;
  readonly activeTools: Map<string, string>;
  cleanupSettlement: Deferred.Deferred<"confirmed" | "quarantined">;
  cleanupState: CleanupState;
  cleanupRecovery?: BackendHandle | undefined;
  cleanupWorker?: Fiber.Fiber<void> | undefined;
  pauseOutcome?: Deferred.Deferred<Runs.SubagentRunView, SubagentError> | undefined;
  latestAssistantText?: string | undefined;
  latestAssistantTruncation?: Runs.SubagentReportTruncation | undefined;
  /** The latest assistant text up to the archive cap while the retained text is cut; released at settlement. */
  latestAssistantFullText?: string | undefined;
  /** Competing controls and outcomes await this reservation outside the registry lock. */
  reportPending?: Deferred.Deferred<void> | undefined;
  pauseRequested: boolean;
  pausedAssignmentEpoch?: number | undefined;
  stoppedByParent: boolean;
  runStateReclaimState: "pending" | "running" | "reclaimed";
  evictionClaim?: { readonly parentRunId?: string | undefined } | undefined;
  readonly canonicalWriterCwd?: CanonicalWriterCwd | undefined;
  writerPool?: WriterPoolEntry | undefined;
  initialization?: RunInitialization | undefined;
  replyPendingRequestId?: string | undefined;
  notificationGeneration: number;
  /** The workspace-coordination notice the run last received, in its task or as a peer notice. */
  peerNotice?: string | undefined;
  /** Counts failures too; view.reportGeneration is the latest accepted report's generation. */
  completionGeneration: number;
  warningSlots: RunWarningSlots;
  readonly completionGenerations: Map<number, Runs.CompletionGenerationRecord>;
  readonly completionClaims: Map<number, string>;
  assignment: AssignmentState;
  nextAssignmentEpoch: number;
  backendFailure?: SubagentError | undefined;
}

/** Replaces the run's latest assistant text, releasing a superseded message's full copy. */
export const recordLatestAssistantText = (record: RunRecord, captured: CapturedOutputText | undefined): void => {
  record.latestAssistantText = captured?.text;
  record.latestAssistantTruncation = captured?.truncation;
  record.latestAssistantFullText = captured?.fullText;
};

export const clearRunActivity = (record: RunRecord): void => {
  record.activeTools.clear();
  const sessionEvents = closeOpenToolSessionEvents(record.view.sessionEvents);
  if (sessionEvents !== record.view.sessionEvents) record.view = { ...record.view, sessionEvents };
};

/** Cleanup has begun and isn't confirmed: it is running, being reverified, or quarantined. */
export const isCleanupOwed = (record: RunRecord): boolean => record.cleanupState.disposition === "pending" || record.cleanupState.disposition === "quarantined";

/** Marks a run whose cleanup hasn't begun as owing it; later dispositions stand. */
export const beginCleanup = (record: RunRecord): void => {
  record.cleanupState = oweCleanup(record.cleanupState);
};

/** Allocate only after admission succeeds, under the lock that transfers ownership to the run. */
export const freshScope = () => ({
  scope: Scope.makeUnsafe(),
  cleanupSettlement: Deferred.makeUnsafe<"confirmed" | "quarantined">(),
  cleanupState: initialCleanup,
});

export const installRecordScope = (record: RunRecord): void => {
  Object.assign(record, freshScope());
  record.cleanupRecovery = undefined;
  record.cleanupWorker = undefined;
};

const runSnapshots = new WeakMap<StoredRunView, { readonly warnings: RunWarningSlots; readonly view: Runs.SubagentRunView }>();

/**
 * The run's frozen public view: its stored view plus the name from its launch, the epoch from its assignment, and its retained warnings. Each stored view
 * freezes once per change of those sources.
 */
export const snapshotRun = (record: RunRecord): Runs.SubagentRunView => {
  const { view, launch, assignment, warningSlots } = record;
  const cached = runSnapshots.get(view);
  if (cached?.view.name === launch.name && cached.view.assignmentEpoch === assignment.epoch && cached.warnings === warningSlots) return cached.view;
  const snapshot = freezeSnapshot({ ...view, name: launch.name, assignmentEpoch: assignment.epoch, ...runWarningFields(warningSlots) });
  runSnapshots.set(view, { warnings: warningSlots, view: snapshot });
  return snapshot;
};

export const commitRunPauseLocked = (record: RunRecord, now: number): Runs.SubagentRunView => {
  record.pauseRequested = false;
  record.pausedAssignmentEpoch = record.assignment.epoch;
  clearRunActivity(record);
  record.view = { ...record.view, state: "paused", question: undefined, currentTool: undefined, lastActivityAt: now };
  return snapshotRun(record);
};

export const completeRunInitialization = (record: RunRecord): PendingInitializationSettlement | undefined => {
  const initialization = record.initialization;
  record.initialization = undefined;
  if (!initialization) return undefined;
  Deferred.doneUnsafe(initialization.settled, Effect.void);
  return initialization.pendingSettlement;
};

export const commitRunInitialization = (record: RunRecord, state: BackendStartupState) => {
  const pending = completeRunInitialization(record);
  record.launch = { ...record.launch, resumeToken: state.resumeToken };
  record.view = {
    ...record.view,
    model: state.model ?? record.view.model,
    effort: state.effort,
    sessionId: state.sessionId,
    ...(state.sessionFile && { sessionFile: state.sessionFile }),
  };
  return pending;
};
