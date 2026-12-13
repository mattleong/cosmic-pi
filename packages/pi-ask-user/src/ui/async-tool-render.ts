import type { AgentToolResult, Theme, ThemeColor, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import * as Preview from "pi-tool-presentation";
import { INLINE_SEPARATOR, SUITE_STATUS_GLYPHS, wrapFacts } from "pi-cosmic-ui/manager";
import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { composeToolComponent, toolRunningLine, toolStatusLine } from "pi-cosmic-ui/tool";
import * as Body from "./tool-body.ts";
import * as Projection from "./tool-render-projection.ts";

import { askUserCompactSummaryFor, asyncAskUserCompactSummaryFor } from "./compact-summary.ts";

const envelope = decodeUnknownOrUndefined(Schema.Struct({ details: Schema.optional(Schema.Unknown), content: Schema.optional(Schema.Unknown) }));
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
    const { state } = row;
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
        // An await spins only until it knows its presentation; a hidden one already has a resume issue.
        if (async && progress) return Body.stateLine(theme, [progress === "open" ? "waiting" : progress]);
        const text = progress === "open" ? toolStatusLine(theme, "waiting", "Needs your input") : toolRunningLine(theme);
        return new Text(text, 0, 0);
      }
    }
    const { rows, states, only } = async ? Projection.asyncView(result?.details) : {};
    const list = async && (!only || Projection.isStatusList(context.args));
    const outcome = async ? only?.outcome : Projection.decodeOutcome(result?.details);
    const decoded = async ? rows !== undefined : outcome !== undefined;
    const state = async ? states?.[0] : outcome?.outcome === "submitted" ? "answered" : outcome?.outcome;
    const answers = state === "answered" && outcome?.outcome === "submitted" ? outcome.answers : undefined;
    const panel = answers && Body.answerPanel(answers, async ? Projection.titlesOf(only?.titles) : Projection.titlesByKey(context.args), theme);
    const collapsed = () => {
      if (context.isError) return Body.emptyBody();
      if (!decoded || (async && !states)) return new Text(Projection.contentText(result?.content), 0, 0);
      if (list && states) return Body.stateLine(theme, states, true);
      if (state === "cancelled") return Body.cancelledLine(theme);
      if (panel) {
        // A blocking call names the questions; a control call's heading does not.
        const heading: unknown = context.state;
        return panel.collapsed(async && heading === undefined ? undefined : { state: heading }, !async && Predicate.isObject(heading) ? heading : undefined);
      }
      return Body.stateLine(theme, states ?? []);
    };
    if (!contentOnly && !options.expanded) return collapsed();
    const raw = Projection.contentText(result?.content);
    const listing = rows?.length && list ? questionnaireList(rows, theme) : undefined;
    const facts = rows ? Projection.requestFacts(rows, list) : [];
    // The call shows the request until the final result, then it belongs above the answers.
    const args = options.isPartial ? undefined : Projection.requestArguments(context.args);
    const request = Body.requestSection(theme, args, decoded);
    if (!decoded) return Body.fallback(theme, raw, context.isError, request);
    const content = Preview.expandedBody(
      request,
      answers && panel?.expanded(Body.answerInCompactHeading(answers, context)),
      listing,
      Body.detailsSection(theme, facts),
    );
    // A list keeps its counts and a lone cancellation its line; expanded issues state pending work.
    return !contentOnly && !context.isError && ((list && states) || state === "cancelled") ? Preview.expandedBody(collapsed(), content) : content;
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

/** An async questionnaire's answer message: what happened as its heading, then the answers. A message whose details don't decode keeps its stored text. */
export const presentAsyncMessage: Preview.CodePreviewMessagePresenter = (input, options, theme) => {
  const message = envelope(input);
  const delivered = Projection.notification(message?.details);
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
    delivered
      ? Preview.expandedBody(
          panel?.expanded(() => lone !== undefined),
          Body.detailsSection(theme, Projection.deliveryFacts(delivered.requestId, delivered.deliveryId)),
        )
      : Body.fallback(theme, raw);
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
    summary: { subject, outcome: cancelled ? "cancelled" : "success", ...Projection.answerFacts(answers?.length ?? 0, lone) },
    // The answers' hidden lines, else the request and delivery IDs.
    expandLabel: panel && lone === undefined && (!preview || panel.hidesMore) ? "answers" : "details",
    // The heading names the questions, so a lone answer may leave its title to it.
    ...(panel && { collapsed: (headingState: WeakKey) => panel.collapsed(undefined, headingState) }),
    ...(cancellation && { collapsed: () => Body.cancelledLine(theme), expanded: () => Preview.expandedBody(Body.cancelledLine(theme), expanded()) }),
  };
};

export const renderAsyncMessage = Preview.withCodePreviewMessageShell(presentAsyncMessage);
