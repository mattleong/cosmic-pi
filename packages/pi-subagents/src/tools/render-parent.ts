import type { Theme, ToolDefinition, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { TUnknown } from "typebox";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import * as Fn from "effect/Function";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Preview from "pi-tool-presentation";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { quoteText } from "pi-cosmic-core/message-text";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { managerStateGlyph } from "pi-cosmic-ui/manager";
import { composeToolComponent, toolStatusLine } from "pi-cosmic-ui/tool";
import { MAX_PARENT_MESSAGE_CHARS, MAX_TOOL_OUTPUT_CHARS } from "../run/limits.ts";
import { rejectedCallIssue } from "./compact-action-failures.ts";
import { QUOTED_TEXT_LIMIT, questionQuote } from "./compact-run-issues.ts";
import { errorSection, previewHeading, previewCall, rejectionAwareCall, textResultBody } from "./render-preview.ts";
import { agentTextLines } from "../ui/agent-text.ts";
import { CONTACT_PARENT_TOOL_NAME } from "../run/tool-policy.ts";

/** A sent question's live status: it waits on the parent's reply. */
const waitingLine = (theme: Theme): string => toolStatusLine(theme, "waiting", "Waiting for reply");

export const CONTACT_PARENT_LABEL = "Contact parent";
/** Leads the result a child reads when its parent answers a question. */
export const PARENT_REPLY_PREFIX = "Parent reply: ";

const ContactSchema = Schema.Struct({
  kind: Schema.Literals(["progress", "warning", "question"]),
  message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PARENT_MESSAGE_CHARS)),
});

const singleTextResult = <TextSchema extends Schema.Top>(text: TextSchema) =>
  Schema.Struct({
    content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text })).check(Schema.isBetweenLength(1, 1)),
    details: Schema.Struct({}),
  });

const ReceiptSchema = singleTextResult(Schema.String.check(Schema.isMaxLength(256)));
const ReplySchema = singleTextResult(Schema.String.check(Schema.isMaxLength(MAX_TOOL_OUTPUT_CHARS), Schema.isStartingWith(PARENT_REPLY_PREFIX)));

const decodeReply = decodeUnknownOrUndefined(ReplySchema, { onExcessProperty: "error" });
const decodeReceipt = decodeUnknownOrUndefined(ReceiptSchema, { onExcessProperty: "error" });

const parentReplyText = Fn.flow(decodeReply, (reply) => reply?.content[0]?.text);

const contactRequest = Fn.flow(decodeUnknownOrUndefined(ContactSchema), (request) =>
  request !== undefined && Str.trim(request.message) ? request : undefined,
);

/** A warning short enough for its issue has nothing more to show expanded. */
const warningSummary = (message: string) => {
  const { line } = quoteText(message, { limit: QUOTED_TEXT_LIMIT });
  const detail = stripTerminalControls(message);
  const warning: Preview.CompactIssue = { severity: "warning", code: "parent-warning", message: line ?? "A warning was sent to the parent", detail };
  return { issues: [warning], outcome: "warning" as const, ...(line === Str.trim(detail) && { expandLabel: false as const }) };
};

/** The error a child's own cancelled question settles with; a routine stop, not a failure. */
const CANCELLED_QUESTION = "Parent question was cancelled.";

const isCancelledQuestion = (result: { readonly content: ReadonlyArray<{ readonly type: string }> }) =>
  Str.trim(Preview.getTextContent(result.content)) === CANCELLED_QUESTION;

export const contactParentCompactSummary: Preview.CompactSummaryProvider = ({ args, result, phase, context }) => {
  const request = contactRequest(args);
  if (!request) return undefined;
  const warning = request.kind === "warning";
  // A collapsed compact row hides the agent's words, so expansion offers them, then any reply.
  const summary: Preview.CompactSummary = {
    action: request.kind,
    subject: "",
    ...(warning ? warningSummary(request.message) : { expandLabel: request.kind === "question" ? "question" : "message" }),
  };
  if (!result) {
    if (phase === "settled" || context.isError) return undefined;
    if (request.kind !== "question" || phase !== "running") return summary;
    // Once sent, an open question waits on the parent's reply, and is quoted as its problem line;
    // expansion adds the rest of one the quote cuts.
    const { quote, cut } = questionQuote(stripTerminalControls(request.message));
    return { ...summary, waiting: true, issues: [{ severity: "attention", code: "parent-question", message: quote }], expandLabel: cut ? "question" : false };
  }
  if (context.isError) {
    if (phase !== "settled") return undefined;
    if (request.kind === "question" && isCancelledQuestion(result)) return { ...summary, counters: ["cancelled"], outcome: "cancelled" };
    return { ...summary, outcome: "error", issues: [rejectedCallIssue(request.kind, Preview.getTextContent(result.content), "the parent")] };
  }
  if (request.kind === "question")
    return parentReplyText(result) === undefined ? undefined : { ...summary, counters: ["answered"], outcome: "success", expandLabel: "reply" };
  if (!isReceipt(request.kind, decodeReceipt(result))) return undefined;
  return { ...summary, counters: ["received"], outcome: warning ? "warning" : "success" };
};

/** Whether a decoded result is the parent's receipt for progress or a warning. */
const isReceipt = (kind: string, receipt: typeof ReceiptSchema.Type | undefined): boolean => receipt?.content[0]?.text === `Parent received ${kind}.`;

/**
 * Delivered progress reads `✓ Received`, as the shell's expanded status line states it. A warning's issue carries its state, so its receipt shows no line
 * collapsed or expanded.
 */
const receivedLine = (theme: Theme): Component => new Text(`${theme.fg("success", managerStateGlyph("done"))} ${theme.fg("muted", "Received")}`, 0, 0);

const MESSAGE_LABELS = { progress: "Progress", warning: "Warning", question: "Question" } as const;

/** The parent's reply without the prefix the child reads, or undefined for another result. */
const replyWords = Fn.flow(parentReplyText, (text) => (text === undefined ? undefined : Fn.pipe(text, Str.slice(PARENT_REPLY_PREFIX.length))));

/** An open question its issue quotes whole shows only there. */
const openQuestionQuotedWhole = (request: typeof ContactSchema.Type, context: { readonly executionStarted: boolean; readonly isPartial: boolean }): boolean =>
  request.kind === "question" && context.executionStarted && context.isPartial && !questionQuote(stripTerminalControls(request.message)).cut;

export const contactParentExpandedContent: NonNullable<Preview.CodePreviewShellOptions["expandedContent"]> = {
  renderCall: (args, theme, context) => {
    const request = contactRequest(args);
    // A warning's words are its issue, unless the call failed before the warning was sent, and so
    // are an open question's while its quote holds all of it.
    if (!request || (request.kind === "warning" && !context.isError)) return new Container();
    if (openQuestionQuotedWhole(request, context)) return new Container();
    return Preview.expandedAuthoredText(theme, MESSAGE_LABELS[request.kind], request.message);
  },
  renderResult: (result, options, theme, context) => {
    const summary = contactParentCompactSummary({ phase: options.isPartial ? "running" : "settled", args: context?.args, result, context });
    const text = Preview.escapeControlChars(Preview.getTextContent(result.content));
    if (summary?.outcome === "cancelled") return new Container();
    if (summary && context.isError) return errorSection(theme, text, context?.args);
    const reply = replyWords(result);
    if (reply !== undefined) return Preview.expandedAuthoredText(theme, "Reply", reply);
    return summary ? new Container() : Preview.expandedText(theme, undefined, Str.split(text, "\n"));
  },
};

const COLLAPSED_REPLY_LINES = 4;

export const contactParentRenderers = {
  renderCall: rejectionAwareCall(CONTACT_PARENT_LABEL, (args, theme, context) => {
    const request = contactRequest(args);
    const message = request && request.kind !== "warning" && !openQuestionQuotedWhole(request, context) ? request.message : undefined;
    const heading = previewHeading({ title: CONTACT_PARENT_LABEL, subtitle: request?.kind }, theme);
    return previewCall(theme, context, heading, {
      label: request && message !== undefined ? MESSAGE_LABELS[request.kind] : undefined,
      text: message,
      ...(request?.kind === "question" && { running: waitingLine }),
    });
  }),
  renderResult(result, options, theme, context) {
    // A cancelled question's status line already says so.
    if (context.isError && isCancelledQuestion(result)) return new Container();
    const reply = context.isError ? undefined : replyWords(result);
    if (reply !== undefined)
      return options.expanded
        ? Preview.expandedAuthoredText(theme, "Reply", reply)
        : composeToolComponent((width) =>
            agentTextLines(`Parent replied: ${reply}`, width, theme, { expanded: false, indent: 0, rows: COLLAPSED_REPLY_LINES }),
          );
    const kind = contactRequest(context.args)?.kind;
    if (!context.isError && kind !== undefined && isReceipt(kind, decodeReceipt(result)))
      return kind === "warning" ? new Container() : options.expanded ? Preview.expandedSection(theme, undefined, receivedLine(theme)) : receivedLine(theme);
    const text = stripTerminalControls(Preview.getTextContent(result.content));
    return textResultBody(theme, text, { expanded: options.expanded, isError: context.isError, args: context.args }, COLLAPSED_REPLY_LINES);
  },
} satisfies Required<Pick<ToolDefinition<TUnknown>, "renderCall" | "renderResult">>;

/**
 * How a session other than the child's own draws `agent_contact_parent`, which only a child registers: the root showing a run's conversation composes the same
 * renderers without the tool.
 */
export const contactParentToolRenderers = (): ToolRenderers =>
  Preview.withCodePreviewRenderers({ name: CONTACT_PARENT_TOOL_NAME, label: CONTACT_PARENT_LABEL }, contactParentRenderers, {
    compactSummary: contactParentCompactSummary,
    expandedContent: contactParentExpandedContent,
  });
