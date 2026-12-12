import type {
  CompactIssue,
  CompactOutcome,
  CompactSummary,
  CompactSummaryProvider,
} from "pi-code-previews";
import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import { findOrUndefined } from "pi-cosmic-core/array";
import { countLabel } from "pi-cosmic-core/display";
import {
  callTitles,
  decodeAsyncControl,
  decodeCallQuestions,
  decodeAsyncRows,
  decodeCompactChoices,
  decodeOutcome,
  decodePresentation,
  headingAnswer,
  isStatusList,
  storedTitlesLabel,
  questionnaireStates,
  stateCounts,
  stateWords,
  type QuestionnaireState,
  type ReplayedAnswer,
  type ReplayedSnapshot,
} from "./tool-render-projection.ts";
import type { QuestionnaireArgs } from "./tool-body.ts";
import type { PendingPresentation } from "../questionnaire/async-model.ts";
import { RESUME_HINT } from "../boundary/host-ui.ts";

/**
 * Control calls name only a request id, so their questions' titles come from the result. Until
 * then, and for a status list, the action alone names the row, as the preview heading
 * `Questionnaire await` does, leaving the row's room to its state.
 */
function identity(args: QuestionnaireArgs, storedTitles?: string): CompactSummary {
  const control = decodeAsyncControl(args);
  if (control)
    return { action: control.action, subject: isStatusList(args) ? "" : (storedTitles ?? "") };
  return { subject: callTitles(args) ?? "questionnaire" };
}

/** Expansion names the questions only when the call asked some. */
const revealed = (args: QuestionnaireArgs): string =>
  decodeCallQuestions(args)?.questions.length ? "questions" : "details";

const QUEUED_ORDER = "Queued questionnaires open automatically in order.";
const QUEUED_ISSUE: CompactIssue = {
  severity: "info",
  code: "questionnaire-queued",
  message: "Queued until earlier questionnaires close",
  detail: QUEUED_ORDER,
};
// The user hides a questionnaire to decide later, so its row keeps saying how to bring it back.
const HIDDEN_ISSUE: CompactIssue = {
  severity: "attention",
  code: "questionnaire-hidden",
  message: `Hidden; ${RESUME_HINT}`,
};

/**
 * Where a live call's questions stand. On screen or hidden, the call waits on the user rather than
 * spinning; queued, it waits its turn. Either way its heading says so instead of counting the
 * questions, and that word stays when the titles shorten to fit.
 */
function presentationSummary(
  presentation: PendingPresentation | undefined,
): Partial<CompactSummary> {
  if (presentation === "open") return { waiting: true, counters: stateWords("waiting") };
  if (presentation === "hidden")
    return { waiting: true, counters: stateWords("hidden"), issues: [HIDDEN_ISSUE] };
  if (presentation === "queued")
    return { queued: true, counters: stateWords("queued"), issues: [QUEUED_ISSUE] };
  return {};
}

/** A call still in progress, with where its questions stand for the user once it reports that. */
function liveSummary(
  args: QuestionnaireArgs,
  presentation?: PendingPresentation,
): CompactSummary | undefined {
  const waits = presentationSummary(presentation);
  const questions = decodeCallQuestions(args)?.questions;
  if (questions?.length)
    return {
      ...identity(args),
      counters: [countLabel(questions.length, "question")],
      ...waits,
      expandLabel: "questions",
    };
  const control = decodeAsyncControl(args);
  if (!control || (control.action !== "status" && !control.requestId)) return undefined;
  return { ...identity(args), ...waits, expandLabel: "details" };
}

type CollapsedStyle = "compact" | "preview";

/**
 * The heading's answer facts: a lone short answer itself, which says the questions were answered
 * however the glyph reads, else how many answers expansion shows (`2 answers`).
 */
function answerFacts(
  args: QuestionnaireArgs,
  answers: readonly ReplayedAnswer[],
): Pick<CompactSummary, "counters" | "subjectState"> {
  const questions = decodeCompactChoices(args)?.questions ?? [];
  // A result's labels are trustworthy only if the call offered them.
  const value = headingAnswer(answers, ({ key, labels }) => {
    const choices = findOrUndefined(questions, (question) => question.key === key)?.choices;
    return choices &&
      Arr.every(labels, (label) => Arr.some(choices, (choice) => choice.label === label))
      ? labels
      : undefined;
  });
  // An answer is a fact about the questions, so it stays even where it is a word the glyph says.
  return value === undefined
    ? { counters: [countLabel(answers.length, "answer")] }
    : { counters: [value], subjectState: true };
}

/**
 * What expanding an answered row reveals. A compact row hides the answers unless its heading
 * carries the lone one, leaving the questions; a preview body shows the answers, so expanding
 * reveals the questions.
 */
function answeredExpandLabel(
  args: QuestionnaireArgs,
  facts: Pick<CompactSummary, "subjectState">,
  style: CollapsedStyle,
): string {
  return style === "compact" && !facts.subjectState ? "answers" : revealed(args);
}

const failedSummary = (args: QuestionnaireArgs): CompactSummary => ({
  ...identity(args),
  outcome: "error",
  expandLabel: revealed(args),
});

export const askUserCompactSummaryFor =
  (style: CollapsedStyle): CompactSummaryProvider<QuestionnaireArgs> =>
  ({ phase, args, result, context }) => {
    if (phase !== "settled")
      return context.isError ? undefined : liveSummary(args, decodePresentation(result?.details));
    const decoded = decodeOutcome(result?.details);
    if (decoded?.outcome === "cancelled")
      return { ...identity(args), outcome: "cancelled", expandLabel: revealed(args) };
    if (context.isError) return failedSummary(args);
    if (!decoded?.answers.length) return undefined;
    const facts = answerFacts(args, decoded.answers);
    return {
      ...identity(args),
      outcome: "success",
      ...facts,
      expandLabel: answeredExpandLabel(args, facts, style),
    };
  };

const DELIVERY_RETAINED = "The saved result stays available to the agent.";

/** How to bring back hidden questionnaires, shown even when collapsed. */
const hiddenIssue = (hidden: number, list: boolean): CompactIssue =>
  hidden === 1 && !list
    ? HIDDEN_ISSUE
    : { ...HIDDEN_ISSUE, message: `${countLabel(hidden, "questionnaire")} hidden; ${RESUME_HINT}` };

/** A failure's issue; under the row's `✗`, one questionnaire's says only what it left undone. */
function questionnaireFailed(count: number, list: boolean): CompactIssue | undefined {
  if (count === 0) return undefined;
  return {
    severity: "error",
    code: "questionnaire-failed",
    message:
      count === 1 && !list
        ? "No answer was recorded"
        : `${countLabel(count, "questionnaire")} failed without an answer`,
  };
}

function deliveryFailed(failed: readonly QuestionnaireState[]): CompactIssue | undefined {
  if (failed.length === 0) return undefined;
  return {
    severity: "warning",
    code: "delivery-failed",
    message:
      failed.length > 1
        ? `Automatic delivery failed for ${failed.length} saved questionnaire results`
        : failed[0] === "answered"
          ? "Answers were saved, but automatic delivery failed"
          : "The cancellation was saved, but automatic delivery failed",
    detail: DELIVERY_RETAINED,
  };
}

/**
 * A listing's counter: each state's count where the questionnaires' states differ, else the total,
 * unless their one state still needs something (`1 needs your input`, `2 failed`).
 */
function listCounters(states: readonly QuestionnaireState[]): readonly string[] {
  const [first] = states;
  const shared =
    (first === "answered" || first === "cancelled") &&
    Arr.every(states, (state) => state === first);
  return shared ? [countLabel(states.length, "questionnaire")] : stateCounts(states);
}

/**
 * How a call's questionnaires stand. A status only looks, so it is neutral, with its
 * questionnaires' states as heading facts, unless one waits on the user or its turn; a failure it
 * finds is a fact, not the call's problem. Other calls show how their questionnaires ended.
 */
function rowsOutcome(states: readonly QuestionnaireState[], inspecting: boolean): CompactOutcome {
  // An open questionnaire needs the user now; a queued one only waits its turn, as Activity marks it.
  const pending =
    states.includes("waiting") || states.includes("hidden")
      ? "attention"
      : states.includes("queued")
        ? "queued"
        : undefined;
  if (inspecting) return pending ?? "returned";
  if (states.includes("failed")) return "error";
  if (states.length > 0 && Arr.every(states, (state) => state === "cancelled")) return "cancelled";
  return pending ?? "success";
}

function rowsSummary(
  args: QuestionnaireArgs,
  rows: readonly ReplayedSnapshot[],
  states: readonly QuestionnaireState[],
  style: CollapsedStyle,
): CompactSummary {
  const list = isStatusList(args) || rows.length !== 1;
  const inspecting = decodeAsyncControl(args)?.action === "status";
  const hidden = Arr.filter(states, (state) => state === "hidden").length;
  const undelivered = Arr.filter(
    states,
    (state, index) =>
      rows[index]?.delivery === "failed" && (state === "answered" || state === "cancelled"),
  );
  const issues = Arr.filter(
    [
      inspecting
        ? undefined
        : questionnaireFailed(Arr.filter(states, (state) => state === "failed").length, list),
      deliveryFailed(undelivered),
      hidden ? hiddenIssue(hidden, list) : undefined,
      states.includes("queued") ? QUEUED_ISSUE : undefined,
    ],
    Predicate.isNotUndefined,
  );
  const [only] = rows;
  const [state] = states;
  const ended = state === "cancelled" || state === "failed";
  const submitted = only?.outcome?.outcome === "submitted" ? only.outcome : undefined;
  const facts: Pick<CompactSummary, "counters" | "subjectState"> =
    list || !state
      ? { counters: listCounters(states) }
      : submitted
        ? answerFacts(args, submitted.answers)
        : inspecting && ended
          ? { counters: stateWords(state), subjectState: true }
          : { counters: ended ? [] : stateWords(state) };
  return {
    ...identity(args, rows.length === 1 ? storedTitlesLabel(only?.titles) : undefined),
    outcome: rowsOutcome(states, inspecting),
    ...(facts.counters?.length ? facts : {}),
    ...(issues.length > 0 && { issues }),
    expandLabel: list
      ? rows.length > 0 && "questionnaires"
      : submitted
        ? answeredExpandLabel(args, facts, style)
        : revealed(args),
  };
}

/** The async tools' summaries for rows drawn in `style`, which decides what expansion reveals. */
export const asyncAskUserCompactSummaryFor =
  (style: CollapsedStyle): CompactSummaryProvider<QuestionnaireArgs> =>
  ({ phase, args, result, context }) => {
    if (phase !== "settled")
      return context.isError ? undefined : liveSummary(args, decodePresentation(result?.details));
    const rows = decodeAsyncRows(result?.details);
    const states = questionnaireStates(rows);
    if (rows && states) {
      const cancelled = states.length > 0 && Arr.every(states, (state) => state === "cancelled");
      if (!context.isError || cancelled) return rowsSummary(args, rows, states, style);
    }
    return context.isError ? failedSummary(args) : undefined;
  };
