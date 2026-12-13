import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type { BackendAssistantTerminal, BackendHandle } from "../backend/model.ts";
import type { ReportArchive, ReportArchiveEntry, ReportArchiveError } from "../completions/archive.ts";
import { hasCompletionGenerationCapacity } from "../completions/claims.ts";
import { errorText, failureFields, guidedText, type GuidedText, type SubagentError, SubagentProcessError } from "./errors.ts";
import {
  runLock,
  beginCleanup,
  clearRunActivity,
  commitRunPauseLocked,
  isInactiveRunRecord,
  isStopClaimedRunRecord,
  recordLatestAssistantText,
  snapshotRun,
  type RunContext,
  type RunRecord,
  type StoredRunView,
} from "./internal.ts";
import type { SubagentReportArchive, SubagentUsage } from "./model.ts";
import { MAX_OUTCOME_PREVIEW_CHARS, REPORT_SAVE_DEADLINE_MILLIS } from "./limits.ts";
import type { RunNotificationDelivery } from "../completions/delivery.ts";
import type { TurnInputGates } from "./turn-input.ts";
import type { RunRecordCleanup } from "./record-cleanup.ts";
import { addUsage, captureOutputText, sanitizeGuidedDiagnostic } from "./state.ts";
import { observeAssignmentStart, type AssignmentActivation } from "./assignment.ts";
import { settledAssignmentLocked, settledFailureMessage, settlementBlocked, type SettlementState } from "./settlement-outcome.ts";
import { isScopeClosed } from "./session-owned.ts";
import { accrueRunUsageLocked } from "./session-usage.ts";
import { foldRunWarnings, foldUserRunWarnings } from "./warnings.ts";

interface RunSettlementDependencies extends Pick<
  RunContext,
  "ownerScope" | "withLock" | "afterReport" | "commitView" | "publish" | "sendPeerNotices" | "sessionUsage"
> {
  readonly delivery: RunNotificationDelivery;
  readonly isClosed?: () => boolean;
  readonly closeRecordScope: RunRecordCleanup["closeRecordScope"];
  readonly claimTurnInputDrain: TurnInputGates["claimTurnInputDrain"];
  /** Session-owned follow-up for a completed worktree writer; it never delays delivery. */
  readonly settleCompletedWorkspace?: ((record: RunRecord, assignmentEpoch: number) => Effect.Effect<void>) | undefined;
  /** Saves each completed report, and each failure longer than its preview, in full; without it, the parent gets previews and agent_read. */
  readonly archiveReport?: ReportArchive | undefined;
}

/** Logs an archive failure or defect under `problem` and goes on without the file. */
const warnArchiveFailure =
  (problem: string) =>
  <A>(effect: Effect.Effect<A, ReportArchiveError>): Effect.Effect<A | undefined> =>
    effect.pipe(
      Effect.catchTag("ReportArchiveError", (error) => Effect.logWarning(`${problem} (${error.reason}).`).pipe(Effect.as(undefined))),
      Effect.catchDefect(() => Effect.logWarning(`${problem} (archive defect).`).pipe(Effect.as(undefined))),
    );

export function settlementOperations(dependencies: RunSettlementDependencies) {
  const { ownerScope, withLock, publish, delivery, sendPeerNotices, claimTurnInputDrain, settleCompletedWorkspace, archiveReport } = dependencies;
  const locked = runLock(withLock);
  const { afterReport } = dependencies;

  const mergeUsageLocked = (record: RunRecord, usage: SubagentUsage) => {
    const merged = addUsage(record.view.usage, usage);
    if (merged === record.view.usage) return Effect.void;
    record.view = { ...record.view, usage: merged };
    accrueRunUsageLocked(dependencies.sessionUsage, record, usage);
    return publish;
  };

  const mutateEventView = (record: RunRecord, assignmentEpoch: number | undefined, update: (view: StoredRunView) => StoredRunView | undefined) =>
    dependencies.commitView(record, () => {
      if (record.reportPending || isInactiveRunRecord(record)) return undefined;
      if (assignmentEpoch !== undefined && (record.assignment.epoch !== assignmentEpoch || record.assignment.phase === "reported")) return undefined;
      const next = update(record.view);
      if (!next) return undefined;
      record.view = next;
      return snapshotRun(record);
    });
  const mergeProcessUsage = (record: RunRecord, source: BackendHandle | undefined, usage: SubagentUsage) =>
    withLock(
      Effect.suspend(() =>
        !source || record.process !== source || isStopClaimedRunRecord(record) || record.view.state === "failed"
          ? Effect.void
          : mergeUsageLocked(record, usage),
      ),
    );

  const pauseFromEvent = (record: RunRecord, now: number, assignmentEpoch: number) =>
    afterReport(record).gen(function* () {
      if (!record.pauseRequested || isInactiveRunRecord(record) || record.assignment.epoch !== assignmentEpoch || record.assignment.phase !== "running")
        return undefined;
      const view = commitRunPauseLocked(record, now);
      delivery.handOnTakenByLocked(record.view.id);
      const outcome = record.pauseOutcome;
      record.pauseOutcome = undefined;
      yield* publish;
      if (outcome) Deferred.doneUnsafe(outcome, Effect.succeed(view));
      return view;
    });
  const discardArchive = (archive: SubagentReportArchive | undefined) =>
    archiveReport && archive
      ? Effect.suspend(() => archiveReport.discard(archive)).pipe(warnArchiveFailure("Uncommitted subagent report file remains"))
      : Effect.void;

  // The writer owns its file until the settlement accepts it. A late save removes its
  // own file; it cannot outlive the session or keep the run's reservation past the deadline.
  const saveArchive = (entry: ReportArchiveEntry): Effect.Effect<SubagentReportArchive | undefined> =>
    archiveReport
      ? Effect.gen(function* () {
          if (isScopeClosed(ownerScope)) {
            yield* Effect.logWarning("Subagent report file wasn't saved (session closing).");
            return undefined;
          }
          // The file, or none once the deadline passed first. Whichever completes it first owns
          // the outcome, so a save that loses removes its file.
          const outcome = yield* Deferred.make<Option.Option<SubagentReportArchive | undefined>>();
          yield* Effect.suspend(() => archiveReport.save(entry)).pipe(
            warnArchiveFailure("Subagent report file wasn't saved"),
            Effect.flatMap((file) => Deferred.succeed(outcome, Option.some(file)).pipe(Effect.flatMap((won) => (won ? Effect.void : discardArchive(file))))),
            // Uninterruptible from its start, so closing the session scope waits for the write.
            Effect.forkIn(ownerScope, { startImmediately: true, uninterruptible: true }),
          );
          const deadline = yield* Effect.sleep(Duration.millis(REPORT_SAVE_DEADLINE_MILLIS)).pipe(
            Effect.andThen(Deferred.succeed(outcome, Option.none())),
            Effect.forkChild({ startImmediately: true }),
          );
          const saved = yield* Deferred.await(outcome);
          yield* Fiber.interrupt(deadline);
          if (Option.isSome(saved)) return saved.value;
          yield* Effect.logWarning("Subagent report file wasn't saved (deadline).");
          return undefined;
        })
      : Effect.undefined;

  const settleLocked = Effect.fn("SubagentSettlement.settleLocked")(function* (
    record: RunRecord,
    state: SettlementState,
    error?: string | GuidedText,
    assignmentEpoch?: number,
  ) {
    if (settlementBlocked(record, state) || (assignmentEpoch !== undefined && record.assignment.epoch !== assignmentEpoch)) {
      // This settlement never reports, so its full text is never archived.
      record.latestAssistantFullText = undefined;
      return { notifyPeers: false, view: snapshotRun(record) };
    }
    if (record.initialization && state !== "stopped") {
      record.initialization.pendingSettlement = { state, ...(error && { error }) };
      return { notifyPeers: false, view: snapshotRun(record) };
    }
    const generation = state !== "stopped" && hasCompletionGenerationCapacity(record) ? record.completionGeneration + 1 : undefined;
    const finalText = state === "completed" ? record.latestAssistantText : undefined;
    const failure = error !== undefined || state === "failed" ? guidedText(error ?? "Run failed.") : undefined;
    const { id, startedAt, userGuidance, usage } = record.view;
    const truncation = record.latestAssistantTruncation;
    // Archive only an admitted generation. The parent reads the model's copy of a failure.
    const entry: ReportArchiveEntry | undefined =
      generation === undefined
        ? undefined
        : finalText
          ? { id, generation, text: record.latestAssistantFullText ?? finalText, ...(truncation && { originalChars: truncation.originalChars }) }
          : state === "failed" && failure && failure.message.length > MAX_OUTCOME_PREVIEW_CHARS
            ? { id, generation, kind: "failure", text: failure.message }
            : undefined;

    let queued = false;
    const commitLocked = Effect.fn("SubagentSettlement.commitLocked")(function* (file?: SubagentReportArchive) {
      const reportArchive = state === "completed" ? file : undefined;
      const errorArchive = state === "failed" ? file : undefined;
      const report = finalText ? { finalText, ...(truncation && { finalTextTruncation: truncation }), ...(reportArchive && { reportArchive }) } : {};
      const errors = failure
        ? { error: failure.message, ...(failure.userMessage !== failure.message && { userError: failure.userMessage }), ...(errorArchive && { errorArchive }) }
        : {};
      const now = yield* Clock.currentTimeMillis;
      const completedScope = state === "completed" && record.process !== undefined ? record.scope : undefined;
      const { pauseOutcome } = record;
      if (generation !== undefined) record.completionGeneration = generation;
      yield* Effect.sync(() => {
        if (completedScope) beginCleanup(record);
        record.pauseOutcome = undefined;
        record.pauseRequested = false;
        clearRunActivity(record);
        record.latestAssistantFullText = undefined;
        if (generation === undefined || state === "stopped") return;
        const warning = foldRunWarnings(record.warningSlots);
        const userWarning = foldUserRunWarnings(record.warningSlots);
        delivery.insertCompletionLocked(record, {
          outcome: state,
          generation,
          ...report,
          ...(state === "failed" && errors),
          ...(warning && { warning }),
          ...(userWarning && userWarning !== warning && { userWarning }),
          ...(userGuidance && { userGuidance }),
          duration: now - startedAt,
          usage,
        });
        queued = true;
      });
      record.notificationGeneration += 1;
      delivery.discardQuestionLocked(id);
      delivery.handOnTakenByLocked(id, state === "completed");
      record.replyPendingRequestId = undefined;
      if (state === "completed") record.assignment.phase = "reported";
      record.view = {
        ...record.view,
        state,
        endedAt: now,
        lastActivityAt: now,
        currentTool: undefined,
        question: undefined,
        ...(state === "completed" && { reportGeneration: record.completionGeneration }),
        ...report,
        ...errors,
      };
      yield* publish;
      const view = snapshotRun(record);
      if (pauseOutcome) Deferred.doneUnsafe(pauseOutcome, Effect.succeed(view));
      // Transfer post-commit work with the outcome, not its interruptible waiter. Peer notices still
      // precede backend closure, and their interruption cannot abandon cleanup. Neither fork joins
      // under the run lock; a closing session refuses both and closes every scope leaf-first.
      if (completedScope) yield* sendPeerNotices.pipe(Effect.ensuring(dependencies.closeRecordScope(record, completedScope)), Effect.forkIn(ownerScope));
      if (state === "completed" && record.view.workspaceId !== undefined && settleCompletedWorkspace)
        yield* settleCompletedWorkspace(record, record.assignment.epoch).pipe(Effect.forkIn(ownerScope));
      return { notifyPeers: completedScope === undefined, view };
    });
    if (!entry || !archiveReport || dependencies.isClosed?.() || isScopeClosed(ownerScope)) return yield* commitLocked();

    // Reserve this assignment, not the entire tree. The session owns the bounded wait and
    // revalidation even if the process consumer or prompt caller is interrupted meanwhile.
    const assignment = record.assignment;
    const pending = Deferred.makeUnsafe<void>();
    record.reportPending = pending;
    const saveAndCommit = Effect.gen(function* () {
      const file = yield* saveArchive(entry);
      return yield* locked
        .gen(function* () {
          if (
            record.reportPending !== pending ||
            record.assignment !== assignment ||
            record.completionGeneration + 1 !== generation ||
            settlementBlocked(record, state)
          )
            return { notifyPeers: false, view: snapshotRun(record) };
          return yield* commitLocked(file);
        })
        .pipe(Effect.ensuring(Effect.suspend(() => (queued ? Effect.void : discardArchive(file)))));
    }).pipe(
      Effect.ensuring(
        locked.sync(() => {
          if (record.reportPending === pending) record.reportPending = undefined;
          Deferred.doneUnsafe(pending, Effect.void);
        }),
      ),
    );
    const saving = yield* Effect.forkIn(saveAndCommit, ownerScope, { uninterruptible: true });
    return { saving };
  }, Effect.uninterruptible);

  const settle = Effect.fn("SubagentSettlement.settle")(function* (...args: Parameters<typeof settleLocked>) {
    const claimed = yield* afterReport(args[0]).use(settleLocked(...args));
    const result = claimed.saving ? yield* Fiber.join(claimed.saving) : claimed;
    if (result.notifyPeers) yield* sendPeerNotices;
    return result.view;
  });

  const failRun = (record: RunRecord, message: string | GuidedText, pendingError?: SubagentError, assignmentEpoch?: number) => {
    const diagnostic = sanitizeGuidedDiagnostic(message);
    return afterReport(record)
      .sync(() => {
        if (isInactiveRunRecord(record) || (assignmentEpoch !== undefined && record.assignment.epoch !== assignmentEpoch)) return false;
        const failure = pendingError ?? SubagentProcessError.make({ operation: "run", ...failureFields(diagnostic) });
        beginCleanup(record);
        record.backendFailure ??= failure;
        record.process?.cancelPending(failure);
        return true;
      })
      .pipe(
        Effect.flatMap((shouldFail) => {
          if (!shouldFail) return Effect.succeed(snapshotRun(record));
          const primaryDiagnostic = sanitizeGuidedDiagnostic(record.backendFailure ? errorText(record.backendFailure) : diagnostic);
          if (record.initialization) return settle(record, "failed", primaryDiagnostic, assignmentEpoch);
          return (record.process ? record.process.terminate("force").pipe(Effect.ignore) : Effect.void).pipe(
            Effect.andThen(settle(record, "failed", primaryDiagnostic, assignmentEpoch)),
          );
        }),
      );
  };

  const replayAssignmentActivation = (record: RunRecord, replay: AssignmentActivation) =>
    replay.view
      ? Effect.succeed(replay.view)
      : runSettledFromBackend(record, replay.assignmentEpoch, replay.terminal).pipe(Effect.map(() => snapshotRun(record)));

  const runStartedFromBackend = Effect.fn("SubagentSettlement.runStartedFromBackend")(function* (record: RunRecord, assignmentEpoch: number) {
    const now = yield* Clock.currentTimeMillis;
    const replay = yield* observeAssignmentStart(dependencies.commitView, record, assignmentEpoch, now);
    if (replay) yield* replayAssignmentActivation(record, replay);
  });

  const runSettledFromBackend = Effect.fn("SubagentSettlement.runSettledFromBackend")(function* (
    record: RunRecord,
    assignmentEpoch: number,
    terminal?: BackendAssistantTerminal,
    isCurrent: () => boolean = () => true,
  ): Effect.fn.Return<void> {
    const phase = yield* afterReport(record).sync(() => settledAssignmentLocked(record, assignmentEpoch, terminal));
    if (phase !== "running") return;
    const finalText =
      terminal?.stopReason === "stop" && terminal.text ? captureOutputText({ text: terminal.text, originalSize: terminal.originalSize }) : undefined;
    // Guidance or a descendant notice admitted before this settlement may restart the child, and
    // one admitted while it waited must be waited for too, so the commit claims the drain again.
    let turnInputsDrained = yield* Deferred.make<void>();
    yield* locked.sync(() => claimTurnInputDrain(record, turnInputsDrained));
    while (true) {
      yield* Deferred.await(turnInputsDrained);
      if (!isCurrent()) return;
      if (record.pauseRequested) {
        const now = yield* Clock.currentTimeMillis;
        if (yield* pauseFromEvent(record, now, assignmentEpoch)) return;
      }
      if (record.stoppedByParent) return;
      const nextDrain = Deferred.makeUnsafe<void>();
      const outcome = yield* afterReport(record).gen(function* () {
        if (isInactiveRunRecord(record) || record.assignment.epoch !== assignmentEpoch || record.assignment.phase !== "running" || !isCurrent())
          return "ignored" as const;
        claimTurnInputDrain(record, nextDrain);
        if (!Deferred.isDoneUnsafe(nextDrain)) return "draining" as const;
        if (!finalText) return "failed" as const;
        recordLatestAssistantText(record, finalText);
        record.pausedAssignmentEpoch = undefined;
        // Reserve or commit in this lock hold, before any new notice can be admitted.
        return yield* settleLocked(record, "completed", undefined, assignmentEpoch);
      });
      if (outcome === "draining") {
        turnInputsDrained = nextDrain;
        continue;
      }
      if (outcome === "failed") yield* failRun(record, settledFailureMessage(terminal), undefined, assignmentEpoch);
      else if (outcome !== "ignored") {
        const result = outcome.saving ? yield* Fiber.join(outcome.saving) : outcome;
        if (result.notifyPeers) yield* sendPeerNotices;
      }
      return;
    }
  });

  return { mutateEventView, mergeProcessUsage, settle, failRun, replayAssignmentActivation, runStartedFromBackend, runSettledFromBackend };
}

export type RunSettlement = ReturnType<typeof settlementOperations>;
