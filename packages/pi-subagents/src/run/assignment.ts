import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { processError, type GuidedText, isOutcomeUncertain, uncertainDelivery, withCause, withGuidance } from "./errors.ts";
import { isInactiveRunRecord, snapshotRun, type RunAccess, type CommitView, type RunRecord } from "./internal.ts";
import type { RunProcessControls } from "./process-lifecycle.ts";
import type { RunSettlement } from "./settlement.ts";
import { advanceIssue } from "./assignment-state.ts";
import { sanitizeGuidedDiagnostic } from "./state.ts";

interface RunAssignmentDependencies extends Pick<RunAccess, "commitView" | "afterReport"> {
  readonly startPrompt: RunProcessControls["startPrompt"];
  readonly replayAssignmentActivation: RunSettlement["replayAssignmentActivation"];
}

const activateLocked = (record: RunRecord, token: string, event: "started" | "confirmed" | "uncertain", now: number) => {
  if (isInactiveRunRecord(record)) return undefined;
  const transition = advanceIssue(record.assignment, token, event);
  if (!transition) return undefined;
  record.assignment = transition.next;
  if (event === "started" || (record.view.state === "starting" && transition.next.phase === "running")) record.runningLocked(now);
  if (transition.next.phase !== "running") return undefined;
  return transition.replay ? { assignmentEpoch: transition.next.epoch, ...transition.replay } : { view: snapshotRun(record) };
};

export type AssignmentActivation = NonNullable<ReturnType<typeof activateLocked>>;

/**
 * The backend and the prompt response race to activate the same attempt. Only the transition that takes its buffered settlement can replay it, after
 * publication.
 */
export const observeAssignmentStart = (commitView: CommitView, record: RunRecord, epoch: number, now: number) =>
  commitView(record, () => {
    if (record.reportPending || record.assignment.epoch !== epoch) return undefined;
    return activateLocked(record, record.assignment.attemptToken, "started", now);
  });

export function assignmentOperations(dependencies: RunAssignmentDependencies) {
  const { commitView, startPrompt, replayAssignmentActivation } = dependencies;

  const finishIssue = Effect.fn("SubagentAssignment.finishIssue")(function* (record: RunRecord, attemptToken: string, warning?: string | GuidedText) {
    const now = yield* Clock.currentTimeMillis;
    const replay = yield* commitView(record, () => {
      if (record.assignment.attemptToken !== attemptToken || record.assignment.phase !== "issuing" || isInactiveRunRecord(record)) return undefined;
      if (warning !== undefined) record.warningLocked(sanitizeGuidedDiagnostic(warning), now);
      return activateLocked(record, attemptToken, warning === undefined ? "confirmed" : "uncertain", now);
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
        const reported = guidance
          ? processError(
              operation,
              `${operation}_outcome_uncertain`,
              withCause(guidance, error),
              uncertainDelivery(operation === "resume" ? "resume" : "command"),
            )
          : error;
        return commitView(record, () => {
          const state = record.assignment;
          if (state.attemptToken === attemptToken && state.phase === "issuing" && state.evidence === "pending" && !isInactiveRunRecord(record))
            record.assignment = { ...state, evidence: "uncertain" };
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
