import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { processError, type GuidedText, isOutcomeUncertain, withCause, withGuidance } from "./errors.ts";
import { isInactiveRunRecord, recordLatestAssistantText, snapshotRun, type RunContext, type RunRecord, type StoredRunView } from "./internal.ts";
import type { RunProcessControls } from "./process-lifecycle.ts";
import type { RunSettlement } from "./settlement.ts";
import { acceptsAssignmentEvent } from "./settlement-outcome.ts";
import { sanitizeGuidedDiagnostic } from "./state.ts";
import { recordRunWarning } from "./warnings.ts";

interface RunAssignmentDependencies extends Pick<RunContext, "commitView" | "afterReport"> {
  readonly startPrompt: RunProcessControls["startPrompt"];
  readonly replayAssignmentActivation: RunSettlement["replayAssignmentActivation"];
}

const isCurrentIssuingAssignment = (record: RunRecord, attemptToken: string): boolean =>
  record.assignment.attemptToken === attemptToken && record.assignment.phase === "issuing" && !isInactiveRunRecord(record);

export const beginNextAssignmentLocked = (record: RunRecord, attemptToken: string, now: number): void => {
  record.pausedAssignmentEpoch = undefined;
  recordLatestAssistantText(record, undefined);
  record.warningSlots = {};
  record.assignment = {
    epoch: record.nextAssignmentEpoch++,
    phase: "issuing",
    attemptToken,
    startedObserved: false,
    outcomeUncertain: false,
    pendingRunSettled: false,
  };
  record.view = {
    ...record.view,
    question: undefined,
    currentTool: undefined,
    state: "starting",
    // Older report payloads remain owned by their completion generations.
    userGuidance: undefined,
    finalText: undefined,
    finalTextTruncation: undefined,
    reportArchive: undefined,
    endedAt: undefined,
    error: undefined,
    errorArchive: undefined,
    lastActivityAt: now,
  };
};

const runningView = (record: RunRecord, now: number): StoredRunView => ({
  ...record.view,
  state: "running",
  endedAt: undefined,
  error: undefined,
  finalText: undefined,
  lastActivityAt: now,
});

const activateLocked = (record: RunRecord, view: StoredRunView) => {
  const { assignment } = record;
  const pending = assignment.pendingRunSettled;
  assignment.phase = "running";
  assignment.pendingRunSettled = false;
  record.view = view;
  return pending ? { assignmentEpoch: assignment.epoch, terminal: pending.terminal } : { view: snapshotRun(record) };
};

export type AssignmentActivation = ReturnType<typeof activateLocked>;

/**
 * The backend and the prompt response race to activate the same attempt. Only the transition that takes its buffered settlement can replay it, after
 * publication.
 */
export const observeAssignmentStart = (commitView: RunContext["commitView"], record: RunRecord, epoch: number, now: number) =>
  commitView(record, () => {
    if (record.reportPending || !acceptsAssignmentEvent(record, epoch)) return undefined;
    record.assignment.startedObserved = true;
    record.pausedAssignmentEpoch = undefined;
    const running: StoredRunView = { ...record.view, state: "running", endedAt: undefined, error: undefined, lastActivityAt: now };
    if (record.assignment.phase === "issuing" && !record.assignment.outcomeUncertain) {
      record.view = running;
      return undefined;
    }
    return activateLocked(record, running);
  });

export function assignmentOperations(dependencies: RunAssignmentDependencies) {
  const { commitView, startPrompt, replayAssignmentActivation } = dependencies;

  const finishIssue = Effect.fn("SubagentAssignment.finishIssue")(function* (record: RunRecord, attemptToken: string, warning?: string | GuidedText) {
    const now = yield* Clock.currentTimeMillis;
    const replay = yield* commitView(record, () => {
      if (!isCurrentIssuingAssignment(record, attemptToken)) return undefined;
      record.assignment.outcomeUncertain = warning !== undefined;
      if (warning !== undefined) {
        const diagnostic = sanitizeGuidedDiagnostic(warning);
        record.view = { ...record.view, ...recordRunWarning(record, record.view.sessionEvents, "system", diagnostic, now) };
        if (!record.assignment.startedObserved) return undefined;
      }
      return activateLocked(record, runningView(record, now));
    });
    return replay ? yield* replayAssignmentActivation(record, replay) : snapshotRun(record);
  });

  // A report proves the attempt's task was issued, so it answers a start request that failed
  // afterwards: an uncertain start's own events can activate and settle the assignment first.
  const answerFailedStart = (record: RunRecord, attemptToken: string) =>
    dependencies
      .afterReport(record)
      .sync(() => (record.assignment.attemptToken === attemptToken && record.assignment.phase === "reported" ? snapshotRun(record) : undefined));

  const submitPrompt = (record: RunRecord, message: string, operation: "start" | "resume", attemptToken: string) =>
    startPrompt(record, message, attemptToken).pipe(
      Effect.catchTag("SubagentProcessError", (error) => {
        if (!isOutcomeUncertain(error)) return Effect.fail(error);
        const guidance =
          operation === "resume"
            ? withGuidance("The resume prompt may already have applied.", "Inspect the run with agent_read before retrying.")
            : record.view.writeIntent === "writer"
              ? withGuidance(
                  "The writer task may have been accepted, but startup could not confirm the outcome.",
                  "Inspect the workspace and the run with agent_read before starting another writer.",
                )
              : undefined;
        const reported = guidance ? processError(operation, `${operation}_outcome_uncertain`, withCause(guidance, error)) : error;
        return commitView(record, () => {
          if (isCurrentIssuingAssignment(record, attemptToken)) record.assignment.outcomeUncertain = true;
        }).pipe(Effect.andThen(Effect.fail(reported)));
      }),
      Effect.andThen(finishIssue(record, attemptToken)),
      Effect.catch((error) => answerFailedStart(record, attemptToken).pipe(Effect.filterOrFail(Predicate.isNotUndefined, () => error))),
    );

  const retainUncertainAssignment = (record: RunRecord, attemptToken: string, warning: string | GuidedText) =>
    finishIssue(record, attemptToken, warning).pipe(Effect.asVoid);

  return { submitPrompt, retainUncertainAssignment };
}

export type RunAssignment = ReturnType<typeof assignmentOperations>;
