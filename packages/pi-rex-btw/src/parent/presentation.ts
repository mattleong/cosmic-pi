import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as DateTime from "effect/DateTime";
import * as Str from "effect/String";
import * as Preview from "pi-tool-presentation";
import { formatBytes } from "pi-cosmic-core/display";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { SUITE_STATUS_GLYPHS } from "pi-cosmic-ui/manager";
import { cachedComponent, composeToolComponent, renderToolHeader, toolRunningLine } from "pi-cosmic-ui/tool";
import { decodeParentToolDetails, entryTime, isReadFailure, readLabel, requestLabel, type ParentReadFailure } from "./contract.ts";
import { parentMessageCount, READ_WINDOW_BYTES, type ConversationItem, type ToolUse } from "./transcript.ts";

export interface ParentToolArgs {
  readonly messages?: number | undefined;
}

const ISSUES: Record<ParentReadFailure["failure"], Preview.CompactIssue> = {
  windowLimit: {
    severity: "error",
    code: "parent_conversation:window_limit",
    message: `No complete parent messages in the last ${formatBytes(READ_WINDOW_BYTES)}`,
    detail: "A single large entry can fill the read window. Asking for more messages won't extend it.",
  },
  missing: {
    severity: "error",
    code: "parent_conversation:missing",
    message: "The parent conversation is no longer available",
    detail: "Its session file was moved or deleted, so this side session can't see the parent. Run /btw in the parent session again to open one that can.",
  },
  unreadable: {
    severity: "error",
    code: "parent_conversation:unreadable",
    message: "Couldn't read the parent conversation",
    detail: "Its session file isn't a regular file this session can open. Run /btw in the parent session again to open one that can.",
  },
};

export const failureIssue = (failure: ParentReadFailure): Preview.CompactIssue => ISSUES[failure.failure];

/** `• parent_conversation last 15 messages`; a failed read keeps its request and says why. */
export const parentCompactSummary: Preview.CompactSummaryProvider<ParentToolArgs> = ({ phase, args, result }) => {
  const requested = requestLabel(parentMessageCount(args.messages));
  if (phase !== "settled") return { subject: requested };
  const details = decodeParentToolDetails(result);
  if (details === undefined) return undefined;
  if (isReadFailure(details)) return { subject: requested, outcome: "error", issues: [failureIssue(details)], expandLabel: "details" };
  // A read only looks, so it is neutral: `• parent_conversation last 15 messages`.
  return {
    subject: readLabel(details),
    outcome: "returned",
    // Collapsed rows show only the heading; expansion shows the whole read, or the parent's id.
    expandLabel: details.items.length > 0 ? "messages" : "details",
  };
};

// What the suite's own message types are to a person; a note of any other type is an extension's.
const NOTE_LABELS: ReadonlyMap<string, string> = new Map([
  ["pi-intercom-message", "Message from another session"],
  ["pi-subagents-completed", "Agent report"],
  ["pi-subagents-question", "Agent question"],
  ["pi-subagents-agent-message", "Message from an agent"],
  ["pi-subagents-stopped", "Agents stopped"],
  ["pi-background-task-finished", "Background task finished"],
  ["pi-ask-user-async-answer", "Questionnaire answer"],
  ["openai-image", "Generated image"],
]);

const roleLabel = (item: ConversationItem): string =>
  item.role === "note" && item.source !== undefined
    ? (NOTE_LABELS.get(item.source) ?? "Extension message")
    : item.role === "shell"
      ? "Shell command"
      : item.role === "summary"
        ? "Summary of earlier messages"
        : Str.capitalize(item.role);

const itemLabel = (item: ConversationItem, now: number): string => Arr.join(Arr.filter([roleLabel(item), entryTime(item.at, now)], Str.isNonEmpty), " · ");

// A call's outcome as codemode's calls mark theirs. One still running when the parent's file was
// read is neutral, since a spinner would freeze.
const TOOL_STATUS = {
  done: { glyph: SUITE_STATUS_GLYPHS.succeeded, color: "success", text: "dim" },
  failed: { glyph: SUITE_STATUS_GLYPHS.failed, color: "error", text: "toolOutput" },
  pending: { glyph: SUITE_STATUS_GLYPHS.neutral, color: "accent", text: "muted" },
} as const;

/** The calls a message made, one per row as `✗ bash pnpm test`, wrapping beneath the call. */
const toolRows = (tools: ReadonlyArray<ToolUse>, theme: Theme): Component =>
  cachedComponent((width) =>
    Arr.flatMap(tools, (tool) => {
      const status = TOOL_STATUS[tool.outcome];
      const call = sanitizeTerminalLine(Str.isEmpty(tool.subject) ? tool.name : `${tool.name} ${tool.subject}`);
      return Arr.map(wrapTextWithAnsi(call, Math.max(1, width - 2)), (part, index) =>
        index === 0 ? `${theme.fg(status.color, status.glyph)} ${theme.fg(status.text, part)}` : `  ${theme.fg(status.text, part)}`,
      );
    }),
  );

const authored = (text: string, theme: Theme, verbatim: boolean): Component =>
  cachedComponent((width) => Preview.authoredTextLines(text, width, theme, { expanded: true, indent: 0, verbatim }));

/** One message: a muted label with its time, its words as markdown, then the tools it ran. */
const itemSection = (item: ConversationItem, theme: Theme, now: number): Component =>
  Preview.expandedSection(
    theme,
    itemLabel(item, now),
    ...(Str.isNonEmpty(item.text) ? [authored(item.text, theme, item.role === "shell")] : []),
    ...(item.tools.length > 0 ? [Preview.expandedSection(theme, undefined, toolRows(item.tools, theme))] : []),
  );

/** The preview heading names what was requested until the result tells us what was read. */
interface ParentRenderState {
  read?: string | undefined;
}

export const renderParentCall = (
  args: ParentToolArgs,
  theme: Theme,
  context: { readonly state: ParentRenderState; readonly executionStarted: boolean; readonly isPartial: boolean },
): Component => {
  const title = "Parent conversation";
  const header = Preview.previewHeadingText(() => {
    const subtitle = context.state.read ?? requestLabel(parentMessageCount(args.messages));
    return renderToolHeader({ title, subtitle }, theme);
  });
  // Issues follow the heading, so an expanded preview row reuses only the heading above them.
  return Preview.expandedBody(
    header,
    Preview.previewIssuesSlot(context),
    composeToolComponent((width) => (width >= 1 && context.executionStarted && context.isPartial ? [toolRunningLine(theme)] : [])),
  );
};

/** Preview rows share their state with the heading; compact rows already name the read. */
export function parentResultBody(result: AgentToolResult<unknown>, theme: Theme, state?: ParentRenderState, expanded = true): Component {
  const details = decodeParentToolDetails(result);
  const conversation = details && !isReadFailure(details) ? details : undefined;
  if (state) state.read = conversation && readLabel(conversation);
  if (!expanded) return Preview.expandedBody();
  if (!details) {
    const lines = Fn.pipe(Preview.getTextContent(result.content), Str.trimEnd, Str.split("\n"));
    return Preview.expandedText(theme, undefined, lines);
  }
  if (!conversation) return Preview.expandedBody();
  const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
  return Preview.expandedBody(
    conversation.items.length === 0 && state ? Preview.expandedText(theme, undefined, [{ text: "No messages yet", tone: "muted" }]) : undefined,
    ...Arr.map(conversation.items, (item) => itemSection(item, theme, now)),
    Preview.expandedDetails(theme, [`Parent session ${conversation.parentId}`]),
  );
}
