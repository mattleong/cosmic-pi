import type { AgentToolResult, Theme, ThemeColor, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import * as Preview from "pi-code-previews";
import { INLINE_SEPARATOR, SUITE_STATUS_GLYPHS, wrapFacts } from "pi-cosmic-ui/manager";
import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { countLabel } from "pi-cosmic-core/display";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { composeToolComponent, toolRunningLine, toolStatusLine } from "pi-cosmic-ui/tool";
import type { PendingPresentation } from "../questionnaire/async-model.ts";
import * as Body from "./tool-body.ts";
import * as Projection from "./tool-render-projection.ts";

import { askUserCompactSummaryFor, asyncAskUserCompactSummaryFor } from "./compact-summary.ts";

const envelope = decodeUnknownOrUndefined(Schema.Struct({ details: Schema.optional(Schema.Unknown), content: Schema.optional(Schema.Unknown) }));
const notification = decodeUnknownOrUndefined(
  Schema.Struct({
    requestId: Schema.String,
    deliveryId: Schema.String,
    generation: Schema.String,
    outcome: Projection.answerOutcome,
    titles: Schema.optional(Schema.Unknown),
  }),
);
type ResultContext = Partial<Pick<Body.RenderContext, "args" | "isError" | "state">>;

type ToolKind = "blocking" | "async";

export function renderAsyncCall(
  args: Body.QuestionnaireArgs,
  theme: Theme,
  context: Pick<Body.RenderContext, "expanded" | "state" | "isPartial" | "executionStarted">,
  isControl = false,
): Component {
  const header = isControl
    ? { title: "Questionnaire", subtitle: Projection.decodeAsyncControl(args)?.action }
    : { title: "Ask user", subtitle: Projection.callTitles(args) };
  return Body.callBody(header, args, theme, context);
}

/** How each listed questionnaire's glyph marks its state, as Activity marks them. */
const LISTED_GLYPHS = {
  waiting: { glyph: SUITE_STATUS_GLYPHS.waiting, color: "accent", says: false },
  hidden: { glyph: SUITE_STATUS_GLYPHS.waiting, color: "accent", says: false },
  queued: { glyph: SUITE_STATUS_GLYPHS.queued, color: "muted", says: true },
  answered: { glyph: SUITE_STATUS_GLYPHS.succeeded, color: "success", says: false },
  cancelled: { glyph: SUITE_STATUS_GLYPHS.stopped, color: "muted", says: true },
  failed: { glyph: SUITE_STATUS_GLYPHS.failed, color: "error", says: true },
} as const satisfies Record<Projection.QuestionnaireState, { readonly glyph: string; readonly color: ThemeColor; readonly says: boolean }>;

/**
 * A list's questionnaires, one glyph-led row each, named by their titles, with the state its glyph doesn't already say: `? Colour · needs your input`, `⊘
 * Scope`.
 */
function questionnaireList(rows: readonly Projection.ReplayedSnapshot[], theme: Theme): Component {
  const entries = Arr.map(rows, (row) => {
    const state = Projection.questionnaireState(row);
    const mark = state === undefined ? undefined : LISTED_GLYPHS[state];
    const name = theme.fg("toolOutput", Projection.storedTitlesLabel(row.titles) ?? row.requestId);
    const words = state === undefined || mark?.says ? [] : Arr.map(Projection.stateWords(state), (word) => theme.fg("muted", word));
    const lead = mark ? `${theme.fg(mark.color, mark.glyph)} ` : "";
    return `${lead}${Arr.join([name, ...words], theme.fg("dim", INLINE_SEPARATOR))}`;
  });
  return Preview.expandedSection(
    theme,
    "Questionnaires",
    composeToolComponent((width) => (width < 1 ? [] : Arr.flatMap(entries, (entry) => wrapFacts(entry, width, "  ")))),
  );
}

// Both tools draw the same result sections. Only async receipts have list, delivery
// and pending states; blocking questions label their answers from the call itself.
const resultRenderer =
  (kind: ToolKind, contentOnly = false) =>
  (input: AgentToolResult<unknown>, options: ToolRenderResultOptions, theme: Theme, context: ResultContext = {}): Component => {
    const async = kind === "async";
    const result = async ? envelope(input) : input;
    if (!contentOnly) {
      Body.markReported(context);
      if (options.isPartial) {
        const progress = Projection.decodePresentation(result?.details);
        if (async) return presentationLine(progress, theme);
        const text = progress === "open" ? toolStatusLine(theme, "waiting", "Needs your input") : toolRunningLine(theme);
        return new Text(text, 0, 0);
      }
    }
    const rows = async ? Projection.decodeAsyncRows(result?.details) : undefined;
    const states = Projection.questionnaireStates(rows);
    const only = rows?.length === 1 ? rows[0] : undefined;
    const list = async && (!only || Projection.isStatusList(context.args));
    const outcome = async ? only?.outcome : Projection.decodeOutcome(result?.details);
    const decoded = async ? rows !== undefined : outcome !== undefined;
    const cancelled = async ? states?.[0] === "cancelled" : outcome?.outcome === "cancelled";
    const answers = outcome?.outcome === "submitted" && (!async || states?.[0] === "answered") ? outcome.answers : undefined;
    const panel = answers && Body.answerPanel(answers, async ? Projection.titlesOf(only?.titles) : Projection.titlesByKey(context.args), theme);
    const collapsed = () => {
      if (context.isError) return Body.emptyBody();
      if (!decoded || (async && !states)) return new Text(Projection.contentText(result?.content), 0, 0);
      if (list && states) return listStatus(states, theme);
      if (cancelled) return Body.cancelledLine(theme);
      if (panel) {
        // A blocking call names the questions; a control call's heading does not.
        const state: unknown = context.state;
        return panel.collapsed(async && state === undefined ? undefined : { state }, !async && Predicate.isObject(state) ? state : undefined);
      }
      if (states?.[0] === "waiting") return Body.waitingState(Projection.stateWords("waiting"), theme);
      return states?.[0] === "queued" ? Body.queuedState(Projection.stateWords("queued"), theme) : Body.emptyBody();
    };
    if (!contentOnly && !options.expanded) return collapsed();
    const content = Body.expandedResult(
      {
        raw: Projection.contentText(result?.content),
        isError: context.isError ?? false,
        decoded,
        answers: panel?.full,
        ...(answers && { answerInHeading: Body.answerInCompactHeading(answers, context) }),
        listing: rows?.length && list ? questionnaireList(rows, theme) : undefined,
        facts: rows ? Projection.requestFacts(rows, list) : [],
        // The call still shows the request until the final result arrives.
        args: options.isPartial ? undefined : Projection.requestArguments(context.args),
      },
      theme,
    );
    // A list keeps its counts and a lone cancellation its line; expanded issues state pending work.
    return !contentOnly && !context.isError && ((list && states) || cancelled) ? Preview.expandedBody(collapsed(), content) : content;
  };

export const renderAsyncResult = resultRenderer("async");
export const renderBlockingResult = resultRenderer("blocking");

export function questionnairePresentation(kind: ToolKind, scheduleAnimation?: Preview.CompactAnimationScheduler) {
  // Read when the shell is, so the summary names what that style's collapsed row hides.
  const summary = kind === "async" ? asyncAskUserCompactSummaryFor : askUserCompactSummaryFor;
  return {
    compactSummary: summary(Preview.captureCodePreviewPresentationPolicy().toolCallCollapsedStyle),
    expandedContent: {
      renderCall: (args: Body.QuestionnaireArgs, theme: Theme, context: Pick<Body.RenderContext, "isPartial">) =>
        Body.pendingRequest(theme, Projection.requestArguments(args), context),
      renderResult: resultRenderer(kind, true),
    },
    scheduleAnimation,
  };
}

/**
 * A live call's line: an await says where its questionnaire stands, as its compact row does, and spins only until it knows. A hidden one's issue already says
 * so and how to resume it.
 */
function presentationLine(presentation: PendingPresentation | undefined, theme: Theme): Component {
  if (presentation === "open") return Body.waitingState(Projection.stateWords("waiting"), theme);
  if (presentation === "hidden") return Body.emptyBody();
  if (presentation === "queued") return Body.queuedState(Projection.stateWords("queued"), theme);
  return new Text(toolRunningLine(theme), 0, 0);
}

function listStatus(states: readonly Projection.QuestionnaireState[], theme: Theme): Component {
  if (!states.length) return Body.mutedState(["No questionnaires", "None"], theme);
  // Hidden and failed questionnaires have their own issues.
  const counted = Arr.filter(states, (entry) => entry !== "hidden" && entry !== "failed");
  if (!counted.length) return Body.emptyBody();
  const line = counted.includes("waiting") ? Body.waitingState : counted.includes("queued") ? Body.queuedState : Body.mutedState;
  return line(Projection.stateCounts(counted, counted.length < states.length), theme);
}

/** An async questionnaire's answer message: what happened as its heading, then the answers. A message whose details don't decode keeps its stored text. */
export const presentAsyncMessage: Preview.CodePreviewMessagePresenter = (input, options, theme) => {
  const message = envelope(input);
  const delivered = notification(message?.details);
  const outcome = delivered?.outcome;
  const titles = Projection.titlesOf(delivered?.titles);
  const raw = Projection.contentText(message?.content);
  const answers = outcome?.outcome === "submitted" ? outcome.answers : undefined;
  const panel = answers && Body.answerPanel(answers, titles, theme);
  const preview = options.collapsedStyle === "preview";
  // A compact heading carries a lone short answer itself, `✓ ask_user_answers Colour · red`, and
  // then expanding shows only the request and delivery IDs; it counts other answers, which
  // expansion shows. A preview body shows the answers beneath a count.
  const lone = !preview && answers ? Projection.headingAnswer(answers) : undefined;
  const expanded = () =>
    Body.expandedResult(
      {
        raw,
        isError: false,
        decoded: delivered !== undefined,
        answers: panel?.full,
        // A compact heading carries a lone short answer, so its body leaves it out.
        answerInHeading: () => lone !== undefined,
        facts: delivered ? Projection.deliveryFacts(delivered.requestId, delivered.deliveryId) : [],
      },
      theme,
    );
  // The icon says whether it was answered or cancelled; the heading names the questions.
  const subject = Projection.storedTitlesLabel(delivered?.titles) ?? "questionnaire";
  const presentation = { name: "ask_user_answers", label: "Answers", expanded };
  // A preview body already shows the stored text that expansion would.
  if (!outcome) return { ...presentation, summary: { subject }, ...(preview ? { collapsed: () => new Text(raw, 0, 0) } : { expandLabel: "message" }) };
  const cancelled = outcome.outcome === "cancelled";
  // The preview heading carries no glyph, so its body names the cancellation.
  const cancellation = preview && cancelled;
  return {
    ...presentation,
    summary: {
      subject,
      outcome: cancelled ? "cancelled" : "success",
      // An answer is a fact about the questions, so it stays even where it is a word the glyph says.
      ...(lone === undefined ? { counters: answers?.length ? [countLabel(answers.length, "answer")] : [] } : { counters: [lone], subjectState: true }),
    },
    // The answers' hidden lines, else the request and delivery IDs.
    expandLabel: panel && lone === undefined && (!preview || panel.hidesMore) ? "answers" : "details",
    // The heading names the questions, so a lone answer may leave its title to it.
    ...(panel && { collapsed: (headingState: WeakKey) => panel.collapsed(undefined, headingState) }),
    ...(cancellation && { collapsed: () => Body.cancelledLine(theme), expanded: () => Preview.expandedBody(Body.cancelledLine(theme), expanded()) }),
  };
};

export const renderAsyncMessage = Preview.withCodePreviewMessageShell(presentAsyncMessage);
