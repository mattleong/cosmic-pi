import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { firstLineMessage } from "pi-cosmic-core/message-text";
import { skippedCandidateRoute, type SkippedProfileCandidate } from "../profiles/model.ts";
import {
  failureEvidence,
  userFailureText,
  isCleanupUnconfirmed,
  isOutcomeUncertain,
  SubagentProcessError,
  subagentErrorCode,
  type SubagentError,
} from "./errors.ts";
import type { RunRecord } from "./internal.ts";
import { backendLaunchRequest, type LaunchPlan } from "./launch-records.ts";
import { nextRouteCandidate, type StartSubagentRequest, type SubagentNextCandidate } from "./model.ts";
import { MAX_ERROR_CHARS, sanitizeDiagnosticText } from "./state.ts";
import { closeOpenToolSessionEvents } from "./session-events.ts";
import { recordRunWarning } from "./warnings.ts";

/**
 * Classifies an attempt's failure, and holds the run's settlements when the launch may move past it: only while the run is still preparing, so the task was
 * never issued, and only on an explicit candidate rejection. Request, admission, cleanup, transport, uncertain-outcome, and uncoded failures never qualify. The
 * backend's recorded failure explains an attempt better than the start error it caused.
 */
export const candidateStartupFailureLocked = (record: RunRecord, attempt: StartSubagentRequest, error: SubagentError) => {
  const cause = record.backendFailure ?? error;
  const code = subagentErrorCode(cause);
  const failure: SkippedProfileCandidate = {
    ...(attempt.selection?.candidateIndex !== undefined && { candidateIndex: attempt.selection.candidateIndex }),
    candidate: skippedCandidateRoute(attempt),
    code,
    reason: sanitizeDiagnosticText(userFailureText(cause), MAX_ERROR_CHARS),
  };
  const fallBack =
    attempt.routeFallback !== undefined &&
    record.assignment.phase === "preparing" &&
    record.view.state === "starting" &&
    !record.stoppedByParent &&
    !isOutcomeUncertain(cause) &&
    !isCleanupUnconfirmed(cause) &&
    failureEvidence(cause).candidateRejected === true;
  // Settlements from the failed candidate's closing process stay pending instead of ending the run;
  // the next candidate's install or the start's failure releases them.
  if (fallBack) record.initialization ??= { settled: Deferred.makeUnsafe<void>() };
  return { failure, fallBack };
};

/** A candidate as a failed run's next-candidate hint writes it. */
const candidateLabel = ({ model, effort }: SkippedProfileCandidate["candidate"]) => `${model}${effort === "default" ? "" : `:${effort}`}`;

const failedLabels = (failed: ReadonlyArray<SkippedProfileCandidate>): string =>
  Arr.join(
    Arr.map(failed, ({ candidate }) => candidateLabel(candidate)),
    ", ",
  );

const failureReason = ({ code, reason }: SkippedProfileCandidate): string => `[${code}] ${firstLineMessage(reason, "startup failed")}`;

/** Names the candidates whose startup failed, then the one the run moved to, then why. */
const fallbackWarning = (failed: ReadonlyArray<SkippedProfileCandidate>, next: string): string => {
  const reasons = Arr.join(
    Arr.map(failed, (failure) => (failed.length === 1 ? failureReason(failure) : `${candidateLabel(failure.candidate)} ${failureReason(failure)}`)),
    "; ",
  );
  return `Fell back from ${failedLabels(failed)} to ${next} before the task was issued: ${reasons}`;
};

/** Why a launch stopped moving through its route before trying another candidate. */
export type FallbackStop = Readonly<{ code: string; reason: string }>;

/**
 * The start's final failure once it moved past at least one candidate or stopped trying, naming each candidate it tried and why it stopped; the failure's own
 * first line still leads.
 */
export const candidateFallbackFailure = (error: SubagentError, tried: ReadonlyArray<SkippedProfileCandidate>, stop?: FallbackStop): SubagentError => {
  const attempts = Arr.join(
    Arr.map(tried, ({ candidate, code }) => `${candidateLabel(candidate)} [${code}]`),
    "; ",
  );
  const withAttempts = (text: string) => {
    const [summary, ...detail] = Str.split(text, "\n");
    return Arr.join(
      [summary, `Route candidates tried: ${attempts}.`, ...(stop ? [`Fallback stopped: [${stop.code}] ${firstLineMessage(stop.reason, "")}`] : []), ...detail],
      "\n",
    );
  };
  return SubagentProcessError.make({
    operation: "start",
    ...failureEvidence(error),
    code: subagentErrorCode(error),
    message: withAttempts(error.message),
    ...(error.userMessage !== undefined && { userMessage: withAttempts(error.userMessage) }),
  });
};

/**
 * Moves a still-preparing run, whose failed candidate's processes are gone, to its next candidate. Identity, assignment, workspace, writer pool, usage, and
 * history stay; the scope, launch and route facts change. The warning names every failed candidate.
 */
export const retargetRunLocked = (record: RunRecord, plan: LaunchPlan, failed: ReadonlyArray<SkippedProfileCandidate>, now: number): void => {
  const next = plan.request;
  const previous = record.initialization;
  record.initialization = { settled: Deferred.makeUnsafe<void>() };
  // The failed candidate's pending settlement is discarded with its process.
  if (previous) Deferred.doneUnsafe(previous.settled, Effect.void);
  // Its processes are confirmed gone, and its writer-pool membership passes to the next candidate.
  Deferred.doneUnsafe(record.cleanupSettlement, Effect.succeed("confirmed"));
  const { view } = record;
  const label = candidateLabel(next);
  const latest = Option.getOrUndefined(Arr.last(failed));
  const warning = fallbackWarning(failed, label);
  const notice = latest ? fallbackWarning([latest], label) : warning;
  record.retargetLocked(backendLaunchRequest(plan, { id: view.id, name: record.launch.name }), {
    model: next.model,
    effort: next.effort,
    context: next.context,
    openaiFastMode: next.openaiFastMode,
    selection: next.selection ?? view.selection,
    nextCandidate: next.routeContinuation ? nextRouteCandidate(next.routeContinuation) : view.nextCandidate,
    lastActivityAt: now,
    ...recordRunWarning(
      record,
      closeOpenToolSessionEvents(view.sessionEvents),
      "system",
      sanitizeDiagnosticText(warning, MAX_ERROR_CHARS),
      now,
      sanitizeDiagnosticText(notice, MAX_ERROR_CHARS),
    ),
  });
};

/** The candidates passed over, without the run's own. */
const passedOver = (record: RunRecord, skippedCandidates: ReadonlyArray<SkippedProfileCandidate>): ReadonlyArray<SkippedProfileCandidate> => {
  const own = record.view.selection.candidateIndex;
  return Arr.filter(skippedCandidates, (skipped) => own === undefined || skipped.candidateIndex !== own);
};

/**
 * Records that no later candidate passed planning and preflight: the run stays on its failed candidate, lists the ones passed over, and names no next
 * candidate.
 */
export const exhaustRouteLocked = (record: RunRecord, skippedCandidates: ReadonlyArray<SkippedProfileCandidate>): void => {
  record.routeHintLocked({ ...record.view.selection, skippedCandidates: passedOver(record, skippedCandidates) }, "none");
};

interface FallbackStopRecord {
  readonly stop: FallbackStop;
  /** Every candidate whose startup failed, the latest last. */
  readonly failed: ReadonlyArray<SkippedProfileCandidate>;
  /** The candidates passed over before the stop, once the route lookup got that far. */
  readonly skippedCandidates?: ReadonlyArray<SkippedProfileCandidate> | undefined;
  /** The failed run's next-candidate hint: kept or replaced. */
  readonly nextCandidate: SubagentNextCandidate | "keep";
  readonly now: number;
}

/**
 * Records why the launch stopped moving through its route, as a system warning that names every failed candidate, and replaces the failed run's next-candidate
 * hint.
 */
export const stopFallbackLocked = (record: RunRecord, stopped: FallbackStopRecord): void => {
  const { stop, failed, skippedCandidates, nextCandidate, now } = stopped;
  const warning = sanitizeDiagnosticText(
    `Stopped falling back after ${failedLabels(failed)} failed to start: [${stop.code}] ${firstLineMessage(stop.reason, "no reason given")}`,
    MAX_ERROR_CHARS,
  );
  const { view } = record;
  record.routeHintLocked(
    skippedCandidates ? { ...view.selection, skippedCandidates: passedOver(record, skippedCandidates) } : view.selection,
    nextCandidate === "keep" ? view.nextCandidate : nextCandidate,
  );
  record.activityLocked({ lastActivityAt: now, ...recordRunWarning(record, view.sessionEvents, "system", warning, now) });
};
