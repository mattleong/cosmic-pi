import { appendMessageSessionEvent, closeOpenToolSessionEvents, userNotice } from "./session-events.ts";
import { initialCleanup, oweCleanup, type CleanupState } from "./cleanup-state.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import type * as Fiber from "effect/Fiber";
import { issueAssignment, advanceInterrupt, type AssignmentState } from "./assignment-state.ts";
import type { BackendDriver, BackendHandle, BackendLaunchRequest, BackendStartupState } from "../backend/model.ts";
import type { CanonicalWriterCwd } from "../boundary/writer-lease.ts";
import type { GuidedText, SubagentError, SubagentNotFoundError } from "./errors.ts";
import * as Runs from "./model.ts";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import type { CapturedOutputText } from "./state.ts";
import { recordRunWarning, runWarningFields, type RunWarningSlots } from "./warnings.ts";
import type { WriterPoolEntry } from "./writer-pool.ts";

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

export interface RunOwner {
  readonly ownerScope: Scope.Scope;
}

export interface RunTree<Node = RunRecord> {
  readonly records: ReadonlyMap<string, Node>;
  readonly withLock: WithRunLock;
}

export interface RunAccess extends RunTree {
  readonly afterReport: ReturnType<typeof reportBarrier>;
  readonly commitView: CommitView;
  readonly publish: Effect.Effect<void>;
  readonly requireRecord: (id: string) => Effect.Effect<RunRecord, SubagentNotFoundError>;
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

export interface InterruptClaim {
  readonly process: BackendHandle;
  readonly scope: Scope.Closeable;
  readonly outcome: Deferred.Deferred<Runs.SubagentRunView>;
}

/** A snapshot adds these fields from the record, so each is written once. */
type DerivedViewField = "writerCleanupQuarantined" | "name" | "assignmentEpoch" | keyof ReturnType<typeof runWarningFields>;

/** The view a record stores; `snapshotRun` adds the derived fields. */
export type StoredRunView = Omit<Runs.SubagentRunView, DerivedViewField>;

export type BackendActivity = Partial<
  Pick<StoredRunView, "model" | "progress" | "lastActivityAt" | "sessionEvents" | "currentTool" | "toolUses" | "userGuidance" | "question">
> & { readonly state?: "running" | "waiting_for_parent" };

type OutcomeFields = Pick<StoredRunView, "finalText" | "finalTextTruncation" | "reportArchive" | "error" | "userError" | "errorArchive">;

type ReclaimState =
  | { readonly phase: "pending" | "reclaimed" }
  | { readonly phase: "running"; readonly token: symbol; readonly scope: Scope.Closeable }
  | { readonly phase: "uncertain"; readonly failure: Runs.SubagentCleanupDiagnostic };

/** A record has one replace-only view. Its transitions are synchronous; callers hold the registry lock through publication. */
export class RunRecord {
  #view: StoredRunView;
  get view(): StoredRunView {
    return this.#view;
  }

  readonly scriptOrigin: boolean;
  scope: Scope.Closeable;
  /** The session backend registry, shared by all candidates. */
  readonly driver: BackendDriver;
  /** The next spawn's request, with the current session's resume token once it started. */
  launch: BackendLaunchRequest;
  /** Latest native parent facts admitted through this run's authenticated Pi channel. */
  parentContext?: Runs.SubagentParentContext | undefined;
  process?: BackendHandle | undefined;
  backendSpawnAttempt?: { readonly scope: Scope.Closeable; readonly settled: Deferred.Deferred<void> } | undefined;
  readonly activeTools = new Map<string, string>();
  cleanupSettlement = Deferred.makeUnsafe<"confirmed" | "quarantined">();
  cleanupState: CleanupState = initialCleanup;
  cleanupRecovery?: BackendHandle | undefined;
  cleanupWorker?: Fiber.Fiber<void> | undefined;
  latestAssistantText?: string | undefined;
  latestAssistantTruncation?: Runs.SubagentReportTruncation | undefined;
  /** The latest assistant text up to the archive cap while the retained text is cut; released at settlement. */
  latestAssistantFullText?: string | undefined;
  /** Competing controls and outcomes await this reservation outside the registry lock. */
  reportPending?: Deferred.Deferred<void> | undefined;
  get pauseRequested() {
    return this.assignment.interrupt !== undefined;
  }
  stoppedByParent = false;
  /** Overlapping leaf-first stops keep even terminal members closed to resume until every traversal exits. */
  subtreeStopClaims = 0;
  #reclaim: ReclaimState = { phase: "pending" };
  get reclaimPhase() {
    return this.#reclaim.phase;
  }
  evictionClaim?: { readonly parentRunId?: string | undefined } | undefined;
  readonly canonicalWriterCwd?: CanonicalWriterCwd | undefined;
  writerPool?: WriterPoolEntry | undefined;
  initialization?: RunInitialization | undefined;
  #reply: StoredRunView["question"];
  get replyPendingRequestId() {
    return this.#reply?.requestId;
  }
  notificationGeneration = 0;
  /** The workspace-coordination notice the run last received, in its task or as a peer notice. */
  peerNotice?: string | undefined;
  /** Counts failures too; view.reportGeneration is the latest accepted report's generation. */
  completionGeneration = 0;
  warningSlots: RunWarningSlots = {};
  readonly completionGenerations = new Map<number, Runs.CompletionGenerationRecord>();
  readonly completionClaims = new Map<number, string>();
  assignment: AssignmentState<InterruptClaim>;
  backendFailure?: SubagentError | undefined;

  constructor(input: {
    readonly view: StoredRunView;
    readonly launch: BackendLaunchRequest;
    readonly scriptOrigin: boolean;
    readonly driver: BackendDriver;
    readonly canonicalWriterCwd?: CanonicalWriterCwd;
    readonly writerPool?: WriterPoolEntry | undefined;
    readonly attemptToken: string;
    readonly scope?: Scope.Closeable;
  }) {
    this.#view = input.view;
    this.launch = input.launch;
    this.driver = input.driver;
    this.scriptOrigin = input.scriptOrigin;
    this.canonicalWriterCwd = input.canonicalWriterCwd;
    this.writerPool = input.writerPool;
    this.scope = input.scope ?? Scope.makeUnsafe();
    this.assignment = { epoch: 1, phase: "preparing", attemptToken: input.attemptToken };
  }

  installScopeLocked() {
    this.scope = Scope.makeUnsafe();
    this.cleanupSettlement = Deferred.makeUnsafe<"confirmed" | "quarantined">();
    this.cleanupState = initialCleanup;
    this.cleanupRecovery = undefined;
    this.cleanupWorker = undefined;
    this.#view = { ...this.view, cleanup: undefined };
  }

  attachProcessLocked(process: BackendHandle) {
    this.process = process;
    if (process.pid !== undefined) this.#view = { ...this.view, pid: process.pid };
  }

  initializeLocked(state: BackendStartupState, lastActivityAt = this.view.lastActivityAt) {
    const pending = completeRunInitialization(this);
    this.launch = { ...this.launch, resumeToken: state.resumeToken };
    this.#view = {
      ...this.view,
      model: state.model ?? this.view.model,
      effort: state.effort,
      sessionId: state.sessionId,
      ...(state.sessionFile && { sessionFile: state.sessionFile }),
      lastActivityAt,
    };
    return pending;
  }

  retargetLocked(
    launch: BackendLaunchRequest,
    candidate: Pick<StoredRunView, "model" | "effort" | "context" | "openaiFastMode" | "selection" | "nextCandidate" | "lastActivityAt" | "sessionEvents">,
  ) {
    this.installScopeLocked();
    this.#reclaim = { phase: "pending" };
    this.launch = launch;
    this.backendFailure = undefined;
    this.activeTools.clear();
    const { pid: _pid, sessionId: _sessionId, sessionFile: _sessionFile, ...view } = this.view;
    this.#view = { ...view, ...candidate };
  }

  routeHintLocked(selection: StoredRunView["selection"], nextCandidate: StoredRunView["nextCandidate"]) {
    this.#view = { ...this.view, selection, nextCandidate };
  }

  beginAssignmentLocked(attemptToken: string, now: number, respawn: boolean) {
    this.stoppedByParent = false;
    this.backendFailure = undefined;
    this.notificationGeneration++;
    this.initialization = respawn ? { settled: Deferred.makeUnsafe<void>() } : undefined;
    recordLatestAssistantText(this, undefined);
    this.warningSlots = {};
    this.assignment = issueAssignment({ epoch: this.assignment.epoch + 1, attemptToken });
    // Older outcomes remain owned by their completion generations.
    this.#view = {
      ...this.view,
      ...this.#endActivity(),
      state: "starting",
      userGuidance: undefined,
      finalText: undefined,
      finalTextTruncation: undefined,
      reportArchive: undefined,
      endedAt: undefined,
      error: undefined,
      userError: undefined,
      errorArchive: undefined,
      lastActivityAt: now,
    };
  }

  runningLocked(now: number) {
    this.#view = { ...this.view, state: "running", endedAt: undefined, error: undefined, userError: undefined, finalText: undefined, lastActivityAt: now };
  }

  activityLocked(change: BackendActivity) {
    this.#view = { ...this.view, ...change };
  }

  warningLocked(warning: string | GuidedText, now: number) {
    this.activityLocked(recordRunWarning(this, this.view.sessionEvents, "system", warning, now));
  }

  messageLocked(direction: "in" | "out", peer: string, text: string, now: number) {
    this.#view = {
      ...this.view,
      lastActivityAt: now,
      sessionEvents: appendMessageSessionEvent(this.view.sessionEvents, direction, peer, text, now),
      messageCount: Math.min(Number.MAX_SAFE_INTEGER, (this.view.messageCount ?? 0) + 1),
    };
  }

  userNoticeLocked(kind: "Reply" | "Guidance" | "Resume", text: string, now: number) {
    this.activityLocked(userNotice(this.view, kind, text, now));
  }

  claimReplyLocked(question: NonNullable<StoredRunView["question"]>) {
    this.#reply = question;
    this.activityLocked({ state: "running", question: undefined });
  }

  // A transport ID can be reused. Only the exact claimed question can be restored.
  finishReplyLocked(question: NonNullable<StoredRunView["question"]>, restore: boolean) {
    if (this.#reply !== question) return false;
    this.#reply = undefined;
    if (!restore || this.view.state !== "running" || this.view.question) return false;
    this.activityLocked({ state: "waiting_for_parent", question });
    return true;
  }

  acceptQuestionLocked(requestId: string) {
    if (this.view.state !== "running" || this.replyPendingRequestId === requestId) return false;
    this.#reply = undefined;
    return true;
  }

  cancelQuestionLocked(requestId: string): BackendActivity | undefined {
    if (this.replyPendingRequestId === requestId) {
      this.#reply = undefined;
      return {};
    }
    if (this.view.state === "waiting_for_parent" && this.view.question?.requestId === requestId) return { state: "running", question: undefined };
    return undefined;
  }

  #endActivity() {
    this.#reply = undefined;
    this.activeTools.clear();
    return { currentTool: undefined, question: undefined, sessionEvents: closeOpenToolSessionEvents(this.view.sessionEvents) };
  }

  ownsInterruptLocked(claim: InterruptClaim) {
    return this.assignment.interrupt?.claim === claim && this.process === claim.process && this.scope === claim.scope && !isInactiveRunRecord(this);
  }

  pauseLocked(claim: InterruptClaim, event: "acknowledged" | "settled", now: number) {
    if (!this.ownsInterruptLocked(claim)) return undefined;
    const next = advanceInterrupt(this.assignment, claim, event);
    if (!next) return undefined;
    this.assignment = next;
    this.#view = { ...this.view, ...this.#endActivity(), state: "paused", lastActivityAt: now };
    const view = snapshotRun(this);
    Deferred.doneUnsafe(claim.outcome, Effect.succeed(view));
    return view;
  }

  stopLocked() {
    this.stoppedByParent = true;
    beginCleanup(this);
    this.#view = { ...this.view, ...this.#endActivity(), state: "stopping" };
  }

  settleLocked(state: PendingInitializationSettlement["state"], now: number, outcome: OutcomeFields) {
    const { epoch, attemptToken, interrupt } = this.assignment;
    this.assignment = { epoch, attemptToken, phase: state === "completed" ? "reported" : "ended" };
    this.latestAssistantFullText = undefined;
    this.notificationGeneration++;
    this.#view = {
      ...this.view,
      ...this.#endActivity(),
      state,
      endedAt: now,
      lastActivityAt: now,
      ...(state === "completed" && { reportGeneration: this.completionGeneration }),
      ...outcome,
    };
    if (interrupt) Deferred.doneUnsafe(interrupt.claim.outcome, Effect.succeed(snapshotRun(this)));
  }

  recordUsageLocked(usage: Runs.SubagentUsage) {
    this.#view = { ...this.view, usage };
  }

  workspaceOutcomeLocked(workspaceOutcome: StoredRunView["workspaceOutcome"]) {
    this.#view = { ...this.view, workspaceOutcome };
  }

  claimReclaimLocked(candidate: boolean) {
    if (this.#reclaim.phase !== "pending" || this.process) return undefined;
    if (candidate ? this.cleanupState.phase !== "handover" : isCleanupOwed(this)) return undefined;
    const token = Symbol();
    this.#reclaim = { phase: "running", token, scope: this.scope };
    return token;
  }

  #quarantineReclaim(failure: Runs.SubagentCleanupDiagnostic) {
    this.cleanupState = { phase: "quarantined", disposition: "quarantined", recoverable: false };
    this.quarantineLocked(failure);
  }

  settleReclaimLocked(token: symbol, failure: Runs.SubagentCleanupDiagnostic | undefined) {
    if (this.#reclaim.phase !== "running" || this.#reclaim.token !== token || this.#reclaim.scope !== this.scope) return;
    if (failure) {
      this.#reclaim = { phase: "uncertain", failure };
      // A failed candidate still owes writer release. Preserve independent lease failure evidence.
      if (!isCleanupOwed(this)) this.#quarantineReclaim(failure);
      return;
    }
    this.#reclaim = { phase: "reclaimed" };
    if (this.view.sessionFile === undefined) return;
    const { sessionFile: _reclaimed, ...view } = this.view;
    this.#view = view;
  }

  markCleanupPendingLocked() {
    beginCleanup(this);
    if (this.cleanupState.disposition === "pending" && this.view.cleanup?.disposition !== "pending")
      this.#view = { ...this.view, cleanup: { ...this.view.cleanup, disposition: "pending" } };
  }

  processClearedLocked(handover: boolean) {
    if (!handover && this.#reclaim.phase === "uncertain") return this.#quarantineReclaim(this.#reclaim.failure);
    this.cleanupWorker = undefined;
    this.process = undefined;
    this.cleanupRecovery = undefined;
    const { pid: _pid, ...view } = this.view;
    this.#view = handover ? view : { ...view, cleanup: { disposition: "confirmed" } };
    if (!handover) Deferred.doneUnsafe(this.cleanupSettlement, Effect.succeed("confirmed"));
  }

  quarantineLocked(diagnostic: Runs.SubagentCleanupDiagnostic, recovery?: BackendHandle) {
    this.cleanupWorker = undefined;
    this.cleanupRecovery = recovery;
    this.#view = { ...this.view, cleanup: { disposition: "quarantined", recovery: recovery ? "stop" : "manual", diagnostic } };
    Deferred.doneUnsafe(this.cleanupSettlement, Effect.succeed("quarantined"));
  }
}

/** Replaces the run's latest assistant text, releasing a superseded message's full copy. */
export const recordLatestAssistantText = (record: RunRecord, captured: CapturedOutputText | undefined): void => {
  record.latestAssistantText = captured?.text;
  record.latestAssistantTruncation = captured?.truncation;
  record.latestAssistantFullText = captured?.fullText;
};

/** Cleanup has begun and isn't confirmed: it is running, being reverified, or quarantined. */
export const isCleanupOwed = (record: RunRecord): boolean => record.cleanupState.disposition === "pending" || record.cleanupState.disposition === "quarantined";

/** Marks a run whose cleanup hasn't begun as owing it; later dispositions stand. */
export const beginCleanup = (record: RunRecord): void => {
  record.cleanupState = oweCleanup(record.cleanupState);
};

/** Only these immutable inputs may influence a cached run snapshot. */
export interface RunSnapshotSource {
  readonly view: StoredRunView;
  readonly launch: Pick<BackendLaunchRequest, "name">;
  readonly assignment: Pick<AssignmentState<InterruptClaim>, "epoch">;
  readonly writerPool?: Pick<WriterPoolEntry, "cleanupQuarantined"> | undefined;
  readonly warningSlots: RunWarningSlots;
}

const runSnapshots = new WeakMap<StoredRunView, { readonly warnings: RunWarningSlots; readonly view: Runs.SubagentRunView }>();

/**
 * The run's frozen public view: its stored view plus the name from its launch, the epoch from its assignment, writer quarantine and its retained warnings. Each
 * stored view freezes once per change of those sources.
 */
export const snapshotRun = (record: RunSnapshotSource): Runs.SubagentRunView => {
  const { view, launch, assignment, warningSlots } = record;
  const writerCleanupQuarantined = record.writerPool?.cleanupQuarantined ? true : undefined;
  const cached = runSnapshots.get(view);
  if (
    cached?.view.name === launch.name &&
    cached.view.assignmentEpoch === assignment.epoch &&
    cached.warnings === warningSlots &&
    cached.view.writerCleanupQuarantined === writerCleanupQuarantined
  )
    return cached.view;
  const snapshot = freezeSnapshot({
    ...view,
    writerCleanupQuarantined,
    name: launch.name,
    assignmentEpoch: assignment.epoch,
    ...runWarningFields(warningSlots),
  });
  runSnapshots.set(view, { warnings: warningSlots, view: snapshot });
  return snapshot;
};

export const completeRunInitialization = (record: RunRecord): PendingInitializationSettlement | undefined => {
  const initialization = record.initialization;
  record.initialization = undefined;
  if (!initialization) return undefined;
  Deferred.doneUnsafe(initialization.settled, Effect.void);
  return initialization.pendingSettlement;
};
