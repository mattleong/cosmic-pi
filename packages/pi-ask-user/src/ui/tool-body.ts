import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth, type Component } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import * as Preview from "pi-code-previews";
import { failureMessage, restatesText } from "pi-cosmic-core/message-text";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { clipToWidth, INLINE_SEPARATOR, SUITE_STATUS_GLYPHS } from "pi-cosmic-ui/manager";
import { cachedComponent, composeToolComponent, renderToolHeader, toolRunningLine, toolStatusLine, type ToolHeader } from "pi-cosmic-ui/tool";
import type { Static } from "typebox";
import type { AskUserAsyncControl, AskUserAsyncToolParameters, AskUserToolParameters } from "../questionnaire/schema.ts";
import { appendWrapped, askerLabel, titleLabel } from "./layout.ts";
import { headingAnswer, requestArguments, type ReplayedAnswer, type RequestArguments, type RequestView } from "./tool-render-projection.ts";

export type RenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
export type QuestionnaireArgs = Partial<Static<typeof AskUserToolParameters> | Static<typeof AskUserAsyncToolParameters> | AskUserAsyncControl>;

export const emptyBody = () => Preview.expandedBody();

export const cancelledLine = (theme: Pick<Theme, "fg">): Component => new Text(toolStatusLine(theme, "stopped", "Cancelled"), 0, 0);

const stateLine = (alternatives: readonly string[], draw: (text: string) => string, inset: number): Component =>
  composeToolComponent((width) => {
    const text = Option.getOrElse(
      Arr.findFirst(alternatives, (entry) => visibleWidth(entry) <= width - inset),
      () => alternatives.at(-1) ?? "",
    );
    return text ? [clipToWidth(draw(Str.capitalize(text)), width)] : [];
  });

export const mutedState = (alternatives: readonly string[], theme: Pick<Theme, "fg">): Component =>
  stateLine(alternatives, (text) => theme.fg("muted", text), 0);

/** Questionnaires still waiting on the user's answers. */
export const waitingState = (alternatives: readonly string[], theme: Pick<Theme, "fg">): Component =>
  stateLine(alternatives, (text) => toolStatusLine(theme, "waiting", text), 2);

/** Questionnaires waiting their turn behind earlier ones, marked as Activity marks them. */
export const queuedState = (alternatives: readonly string[], theme: Pick<Theme, "fg">): Component =>
  stateLine(alternatives, (text) => theme.fg("muted", `${SUITE_STATUS_GLYPHS.queued} ${text}`), 2);

// Each continuation hangs past nested rows like a choice or an answer's note.
const CONTINUATION_HANG = 4;
const CONTINUATION_PREFIX = Fn.pipe(" ", Str.repeat(CONTINUATION_HANG));

const TRAILING_PUNCTUATION = /[\s.,;:]+$/u;

// Prepare the answer and its optional note together. Width changes never rescan the full text.
function answerLines(answers: readonly ReplayedAnswer[], titles: ReadonlyMap<string, string>, theme: Theme) {
  const field = (text: string, label: string, note: boolean) => {
    const [first, ...rest] = Str.split(stripTerminalControls(text), /\r?\n/u);
    const hidesMore = Arr.some(rest, (entry) => Str.isNonEmpty(Str.trim(entry)));
    return {
      first,
      rest,
      hidesMore,
      shown: hidesMore ? `${Fn.pipe(first, Str.replace(TRAILING_PUNCTUATION, ""))}…` : first,
      style: note ? (value: string) => theme.fg("dim", value) : Fn.identity<string>,
      indent: note ? "  " : "",
      lead: note ? theme.fg("dim", "Note: ") : theme.fg("muted", `${label}: `),
      compact: note ? `  ${theme.fg("dim", "Note: ")}` : `${theme.fg("muted", `${label}:`)} `,
    };
  };
  return Arr.flatMap(answers, (answer) => {
    const value = answer.kind === "choices" ? Arr.join(answer.labels, ", ") : answer.text;
    const label = titleLabel(titles.get(answer.key) ?? answer.key);
    const row = field(value, label, false);
    return answer.note === undefined ? [row] : [row, field(answer.note, "Note", true)];
  });
}

/** Shared answer and note lines for messages, blocking results and async receipts. */
export function answerPanel(answers: readonly ReplayedAnswer[], titles: ReadonlyMap<string, string>, theme: Theme) {
  const lines = answerLines(answers, titles, theme);
  const hidesMore = Arr.some(lines, (line) => line.hidesMore);
  const full = cachedComponent((width) => {
    const rows: string[] = [];
    for (const { indent, lead, first, rest, style } of lines) {
      appendWrapped(rows, indent, lead + style(first), width, CONTINUATION_HANG);
      for (const line of rest) appendWrapped(rows, indent + CONTINUATION_PREFIX, style(line), width);
    }
    return rows;
  });
  const collapsed = (row?: { readonly state: unknown }, heading?: WeakKey): Component => {
    const [only] = answers;
    const title = only && titles.get(only.key);
    // Only a lone answer with an uncut title can leave its label to the heading.
    const lone = titles.size === 1 && answers.length === 1 && title !== undefined && stripTerminalControls(title) === titleLabel(title);
    const hint = row && hidesMore ? Preview.hiddenPreviewExpandHintForShell(row, theme, "answers") : "";
    const draw = (bare: boolean) =>
      cachedComponent((width) => {
        const rows = Arr.map(lines, ({ first, shown, compact, indent, style }) => {
          const lead = bare && !indent ? "" : compact;
          const room = width - visibleWidth(lead);
          return visibleWidth(shown) <= room ? lead + style(shown) : clipToWidth(lead + style(Preview.endElide(first, room)), width);
        });
        if (hint) rows.push(clipToWidth(hint, width));
        return rows;
      });
    const labeled = draw(false);
    if (!lone || heading === undefined) return labeled;
    const bare = draw(true);
    // The heading reports its layout immediately before the body draws.
    return {
      render: (width) => (Preview.headingShowedSubject(heading) ? bare : labeled).render(width),
      invalidate() {
        labeled.invalidate();
        bare.invalidate();
      },
    };
  };
  return { full, hidesMore, collapsed };
}

const rawResultSection = (theme: Theme, text: string, isError: boolean): Component =>
  Preview.expandedSection(theme, isError ? "Error" : "Raw result", new Text(theme.fg(isError ? "error" : "toolOutput", text), 0, 0));

// The shell's error issue already shows a one-sentence error; repeating it as detail adds nothing.
const restatesIssue = (raw: string, isError: boolean): boolean => isError && restatesText(raw, failureMessage(raw, ""));

const detailsSection = (theme: Theme, facts: readonly string[]): Component => Preview.expandedDetails(theme, Arr.map(facts, stripTerminalControls));

const MODE_NOTES = { single: undefined, multiple: "any number", text: "written answer" } as const;

function requestRows(request: RequestView, theme: Theme, width: number): string[] {
  const lines: string[] = [];
  const append = (prefix: string, text: string, hang = 0) => appendWrapped(lines, prefix, text, width, hang);
  // The asker reads as the questions' titles do; arguments normalization hasn't run on a replay.
  const asker = Str.trim(request.askedBy ?? "");
  if (asker.length > 0) append("", `${theme.fg("muted", "Asked by:")} ${theme.fg("text", askerLabel(asker))}`);
  for (const question of request.questions) {
    const note = MODE_NOTES[question.mode ?? "single"];
    append("", `${theme.fg("muted", `${titleLabel(question.title)}:`)} ${theme.fg("text", stripTerminalControls(question.prompt))}`, CONTINUATION_HANG);
    // The mode note is a fact of its own: it follows the prompt whole, or leads a continuation row
    // with its separator, so no line ends with one.
    if (note) {
      const last = lines.length - 1;
      const joined = `${lines[last] ?? ""}${theme.fg("dim", `${INLINE_SEPARATOR}${note}`)}`;
      if (visibleWidth(joined) <= width) lines[last] = joined;
      else append(CONTINUATION_PREFIX, theme.fg("dim", `${Str.trimStart(INLINE_SEPARATOR)}${note}`));
    }
    Arr.forEach(question.choices ?? [], (choice, index) => {
      const description = choice.description ? ` — ${stripTerminalControls(choice.description)}` : "";
      const number = `${index + 1}. `;
      append("  ", `${theme.fg("text", `${number}${stripTerminalControls(choice.label)}`)}${theme.fg("muted", description)}`, number.length);
      if (choice.preview) for (const line of Str.split(stripTerminalControls(choice.preview), /\r?\n/u)) append("       ", theme.fg("dim", line));
    });
  }
  const work = (label: string, text?: string) => {
    if (text) append("", theme.fg("muted", `${label}: ${stripTerminalControls(text)}`), CONTINUATION_HANG);
  };
  work("Meanwhile", request.independentWork);
  work("Blocked until answered", request.blockedWork);
  return lines;
}

/**
 * The questions a call asked, written out readably with every prompt, choice, description, and preview. Calls whose arguments don't read as a questionnaire
 * keep their raw arguments, and a control call's arguments are dropped only once its decoded result names the request.
 */
function requestSection(theme: Theme, args: RequestArguments | undefined, identified = false): Component {
  // Tool arguments are always objects; anything else has no fields to show.
  if (!args) return emptyBody();
  const { control, request } = args;
  if (control) return identified ? emptyBody() : detailsSection(theme, [control.requestId ?? "All retained questionnaires"]);
  if (!request) return Preview.expandedArguments(theme, args.fields);
  return Preview.expandedSection(
    theme,
    "Questions",
    cachedComponent((width) => requestRows(request, theme, width)),
  );
}

/** Before a result arrives the call shows what it asked; afterward the result shows the request above its answers. */
export const pendingRequest = (theme: Theme, args: RequestArguments | undefined, context: Pick<RenderContext, "isPartial">): Component =>
  context.isPartial ? requestSection(theme, args) : emptyBody();

// Rows whose call has reported progress or a result, keyed by the row's shared renderer state.
const reportedRows = new WeakSet<object>();

/** Records that a row's result renderer drew, so its call no longer spins in its place. */
export const markReported = (context: Partial<Pick<RenderContext, "state">>): void => {
  const state: unknown = context.state;
  if (Predicate.isObject(state)) reportedRows.add(state);
};

export function callBody(
  header: ToolHeader,
  args: QuestionnaireArgs,
  theme: Theme,
  context: Pick<RenderContext, "expanded" | "state" | "isPartial" | "executionStarted">,
): Component {
  const state: unknown = context.state;
  const row = Predicate.isObject(state) ? state : undefined;
  // The heading reports whether it showed its titles whole, so an answer beneath may drop its label.
  const heading = Preview.previewHeadingText(() => renderToolHeader(header, theme), row);
  // A started call spins until it reports where its questions stand, as its expanded row does.
  const running = context.executionStarted && context.isPartial;
  const body = context.expanded
    ? pendingRequest(theme, requestArguments(args), context)
    : composeToolComponent((width) =>
        width >= 1 && running && !(row !== undefined && reportedRows.has(row)) ? [clipToWidth(toolRunningLine(theme), width)] : [],
      );
  return Preview.expandedBody(heading, Preview.previewIssuesSlot(context), body);
}

interface ExpandedResultInput {
  /** The model-facing text, shown only when the details don't decode. */
  readonly raw: string;
  readonly isError: boolean;
  readonly decoded: boolean;
  readonly answers?: Component | undefined;
  /** Whether the heading drawn just before the body carried the lone answer as its fact, read as the body draws, so the answer shows once. */
  readonly answerInHeading?: () => boolean;
  /** A result section between the request and the details, such as a list of questionnaires. */
  readonly listing?: Component | undefined;
  /** Technical facts, such as request and delivery IDs, for the dim details section. */
  readonly facts?: readonly string[];
  /** The call's arguments, written out above the answers once the result arrived. */
  readonly args?: RequestArguments | undefined;
}

/** A section drawn only while `hidden` says nothing else on the row shows it. */
const unlessShown = (hidden: () => boolean, component: Component): Component => ({
  render: (width) => (hidden() ? [] : component.render(width)),
  invalidate: () => component.invalidate(),
});

/**
 * Whether a row's expanded compact heading, drawn just before its body, carried `answers` as its fact. Only a compact heading records its counter, so a preview
 * row always keeps its answers.
 */
export const answerInCompactHeading = (answers: readonly ReplayedAnswer[], context: Partial<Pick<RenderContext, "state">>) => (): boolean => {
  const state: unknown = context.state;
  if (!Predicate.isObject(state)) return false;
  const shown = Preview.headingCounter(state);
  return shown !== undefined && shown === headingAnswer(answers);
};

/** The result in the shared order: what was asked, then the answers or list, then Details. */
export function expandedResult(input: ExpandedResultInput, theme: Theme): Component {
  const request = requestSection(theme, input.args, input.decoded);
  if (!input.decoded)
    return Preview.expandedBody(input.raw && !restatesIssue(input.raw, input.isError) ? rawResultSection(theme, input.raw, input.isError) : undefined, request);
  const answers = input.answers && Preview.expandedSection(theme, "Answers", input.answers);
  return Preview.expandedBody(
    request,
    answers && input.answerInHeading ? unlessShown(input.answerInHeading, answers) : answers,
    input.listing,
    detailsSection(theme, input.facts ?? []),
  );
}
