import type { CompactIssue, CompactOutcome, CompactSummary, CompactSummaryProvider } from "pi-code-previews";
import * as Arr from "effect/Array";
import { findOrUndefined } from "pi-cosmic-core/array";
import { countLabel } from "pi-cosmic-core/display";
import * as Projection from "./tool-render-projection.ts";
import type { QuestionnaireArgs } from "./tool-body.ts";
import type { PendingPresentation } from "../questionnaire/async-model.ts";
import { RESUME_HINT } from "../boundary/host-ui.ts";

const QUEUED_ISSUE: CompactIssue = {
  severity: "info",
  code: "questionnaire-queued",
  message: "Queued until earlier questionnaires close",
  detail: "Queued questionnaires open automatically in order.",
};
// The user hides a questionnaire to decide later, so its row keeps saying how to bring it back.
const HIDDEN_ISSUE: CompactIssue = { severity: "attention", code: "questionnaire-hidden", message: `Hidden; ${RESUME_HINT}` };

/**
 * Where a live call's questions stand. On screen or hidden, the call waits on the user rather than spinning; queued, it waits its turn. Either way its heading
 * says so instead of counting the questions, and that word stays when the titles shorten to fit.
 */
function presentationSummary(presentation: PendingPresentation | undefined): Partial<CompactSummary> {
  if (presentation === "open") return { waiting: true, counters: Projection.stateWords("waiting") };
  if (presentation === "hidden") return { waiting: true, counters: Projection.stateWords("hidden"), issues: [HIDDEN_ISSUE] };
  if (presentation === "queued") return { queued: true, counters: Projection.stateWords("queued"), issues: [QUEUED_ISSUE] };
  return {};
}

type CollapsedStyle = "compact" | "preview";

/**
 * The heading's answer facts: a lone short answer itself, which says the questions were answered however the glyph reads, else how many answers expansion shows
 * (`2 answers`).
 */
function answerFacts(args: QuestionnaireArgs, answers: readonly Projection.ReplayedAnswer[]): Pick<CompactSummary, "counters" | "subjectState"> {
  const questions = Projection.decodeCompactChoices(args)?.questions ?? [];
  // A result's labels are trustworthy only if the call offered them.
  const value = Projection.headingAnswer(answers, ({ key, labels }) => {
    const choices = findOrUndefined(questions, (question) => question.key === key)?.choices;
    return choices && Arr.every(labels, (label) => Arr.some(choices, (choice) => choice.label === label)) ? labels : undefined;
  });
  // An answer is a fact about the questions, so it stays even where it is a word the glyph says.
  return value === undefined ? { counters: [countLabel(answers.length, "answer")] } : { counters: [value], subjectState: true };
}

/**
 * A listing's counter: each state's count where the questionnaires' states differ, else the total, unless their one state still needs something (`1 needs your
 * input`, `2 failed`).
 */
function listCounters(states: readonly Projection.QuestionnaireState[]): readonly string[] {
  const [first] = states;
  const shared = (first === "answered" || first === "cancelled") && Arr.every(states, (state) => state === first);
  return shared ? [countLabel(states.length, "questionnaire")] : Projection.stateCounts(states);
}

/**
 * How a call's questionnaires stand. A status only looks, so it is neutral, with its questionnaires' states as heading facts, unless one waits on the user or
 * its turn; a failure it finds is a fact, not the call's problem. Other calls show how their questionnaires ended.
 */
function rowsOutcome(states: readonly Projection.QuestionnaireState[], inspecting: boolean): CompactOutcome {
  // An open questionnaire needs the user now; a queued one only waits its turn, as Activity marks it.
  const pending = states.includes("waiting") || states.includes("hidden") ? "attention" : states.includes("queued") ? "queued" : undefined;
  if (inspecting) return pending ?? "returned";
  if (states.includes("failed")) return "error";
  if (states.length > 0 && Arr.every(states, (state) => state === "cancelled")) return "cancelled";
  return pending ?? "success";
}

function issuesFor(rows: readonly Projection.ReplayedSnapshot[], states: readonly Projection.QuestionnaireState[], list: boolean, inspecting: boolean) {
  const issues: CompactIssue[] = [];
  const count = (target: Projection.QuestionnaireState) => Arr.filter(states, (state) => state === target).length;
  const failed = count("failed");
  const hidden = count("hidden");
  const undelivered = Arr.filter(states, (state, index) => rows[index]?.delivery === "failed" && (state === "answered" || state === "cancelled"));
  // A status only reports failures as facts. A single failure under ✗ says what it left undone.
  if (!inspecting && failed)
    issues.push({
      severity: "error",
      code: "questionnaire-failed",
      message: list ? `${countLabel(failed, "questionnaire")} failed without an answer` : "No answer was recorded",
    });
  if (undelivered.length)
    issues.push({
      severity: "warning",
      code: "delivery-failed",
      message:
        undelivered.length > 1
          ? `Automatic delivery failed for ${undelivered.length} saved questionnaire results`
          : undelivered[0] === "answered"
            ? "Answers were saved, but automatic delivery failed"
            : "The cancellation was saved, but automatic delivery failed",
      detail: "The saved result stays available to the agent.",
    });
  if (hidden) issues.push(list ? { ...HIDDEN_ISSUE, message: `${countLabel(hidden, "questionnaire")} hidden; ${RESUME_HINT}` } : HIDDEN_ISSUE);
  if (states.includes("queued")) issues.push(QUEUED_ISSUE);
  return issues;
}

/** A control call knows only its action until a single receipt supplies its titles. */
const summaryFor =
  (async: boolean) =>
  (style: CollapsedStyle): CompactSummaryProvider<QuestionnaireArgs> =>
  ({ phase, args, result, context }) => {
    const control = Projection.decodeAsyncControl(args);
    const questions = Projection.decodeCallQuestions(args)?.questions ?? [];
    const identity = control ? { action: control.action, subject: "" } : { subject: Projection.titlesLabel(questions) ?? "questionnaire" };
    const expandLabel = questions.length ? "questions" : "details";
    const base = { ...identity, expandLabel };
    if (phase !== "settled") {
      if (context.isError || (!questions.length && control?.action !== "status" && !control?.requestId)) return undefined;
      return {
        ...base,
        ...(questions.length > 0 && { counters: [countLabel(questions.length, "question")] }),
        ...presentationSummary(Projection.decodePresentation(result?.details)),
      };
    }
    // A preview body shows the answers. Compact rows hide them unless the heading
    // itself carries the lone answer, leaving only the questions to reveal.
    const answered = (answers: readonly Projection.ReplayedAnswer[]) => {
      const facts = answerFacts(args, answers);
      return { ...facts, expandLabel: style === "compact" && !facts.subjectState ? "answers" : expandLabel };
    };
    const failed = context.isError ? { ...base, outcome: "error" as const } : undefined;
    if (!async) {
      const outcome = Projection.decodeOutcome(result?.details);
      if (outcome?.outcome === "cancelled") return { ...base, outcome: "cancelled" };
      if (failed || !outcome?.answers.length) return failed;
      return { ...identity, ...answered(outcome.answers), outcome: "success" };
    }
    const rows = Projection.decodeAsyncRows(result?.details);
    const states = Projection.questionnaireStates(rows);
    if (!rows || !states || (failed && (!states.length || Arr.some(states, (state) => state !== "cancelled")))) return failed;
    const inspecting = control?.action === "status";
    const list = rows.length !== 1 || (inspecting && control.requestId === undefined);
    const issues = issuesFor(rows, states, list, inspecting);
    const summary = { ...base, outcome: rowsOutcome(states, inspecting), ...(issues.length > 0 && { issues }) };
    const [state] = states;
    if (list || !state) return { ...summary, counters: listCounters(states), expandLabel: rows.length > 0 && "questionnaires" };
    const [only] = rows;
    if (control) summary.subject = Projection.storedTitlesLabel(only?.titles) ?? "";
    if (only?.outcome?.outcome === "submitted") return { ...summary, ...answered(only.outcome.answers) };
    const ended = state === "cancelled" || state === "failed";
    if (ended && !inspecting) return summary;
    return { ...summary, counters: Projection.stateWords(state), ...(ended && { subjectState: true }) };
  };

export const askUserCompactSummaryFor = summaryFor(false);
export const asyncAskUserCompactSummaryFor = summaryFor(true);
