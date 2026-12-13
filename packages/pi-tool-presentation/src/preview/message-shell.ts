import type { MessageRenderer, MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { toolTitle } from "../tools/presentation";
import { stack } from "../tools/renderers/shared/components";
import { Box, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Fn from "effect/Function";
import { contentText } from "pi-cosmic-core/message-text";
import { composeToolComponent } from "pi-cosmic-ui/tool";
import type { ToolCallCollapsedStyle } from "../config/schema";
import { sharedPresentation, type SharedPresentation } from "../config/state";
import { escapeControlChars } from "../shared/terminal-text";
import { planCompactPresentation } from "../tools/compact-presentation";
import { compactStatus, type CompactSummary } from "../tools/compact-summary";
import { BorderedToolCall, statusBorderColor } from "./bordered-tool-call";
import { renderCompactIssues } from "./compact-issues";
import { layoutExpandedCompactHeading, layoutTaggedCompactRow } from "./compact-row";
import { showsAffordance } from "./expand-affordance";
import { drawWithBodyLabel } from "./expanded-section";
import { headingWrapped, recordHeadingSubject } from "./heading-coverage";
import { layoutTaggedHeading } from "./heading-tag";
import { layoutPreviewHeadingRow, wrappedPreviewHeading } from "./preview-heading";
import { lastDraw } from "./last-draw";
import { statusBackground } from "./self-background";

/** A custom message presented like a settled tool row: its heading, then what someone wrote. */
export interface CodePreviewMessage {
  /** The compact row's label, like a tool name. */
  readonly name: string;
  /** The preview heading's title; defaults to `name`. */
  readonly label?: string | undefined;
  /** The settled heading: action, subject, counters, metadata, outcome, and issues. */
  readonly summary: CompactSummary;
  /**
   * The collapsed preview-style body, which the caller bounds, such as authored text cut to about ten rows. Only preview style draws it: a collapsed compact
   * message is its heading row and its problem lines, and its words show only expanded. `headingState` is the key `headingShowedSubject` reads, as for the
   * expanded body.
   */
  readonly collapsed?: ((headingState: WeakKey) => Component | undefined) | undefined;
  /**
   * The complete expanded body; defaults to the collapsed body. `headingState` is the key `headingShowedSubject` reads, so the body can leave out a subject the
   * heading showed whole.
   */
  readonly expanded?: ((headingState: WeakKey) => Component | undefined) | undefined;
  /**
   * What expansion reveals, such as `report`, `message`, or `answers`: in both styles the collapsed message's heading then ends in its tag, a bare `▸`, unless
   * a collapsed preview body already ends in an affordance. Defaults to the summary's `expandLabel`. Where neither is set, a collapsed compact message with a
   * body still offers it, named by its `bodyLabel`, else `message` for a delivered message, else `details`.
   */
  readonly expandLabel?: string | undefined;
  /** Native components, such as images, drawn unchanged below the frame as Pi draws tool images. */
  readonly attachments?: ReadonlyArray<Component> | undefined;
  /**
   * The label, such as `Report`, of the expanded body's unlabeled section beneath a heading that wraps, whose continuation rows would otherwise share the
   * words' column. A delivered message (`summary.messageIcon`) defaults to `Message`; other messages get one only when they set it.
   */
  readonly bodyLabel?: string | undefined;
}

export interface CodePreviewMessageOptions extends MessageRenderOptions {
  /** The owner's collapsed style, for bodies that differ between styles. */
  readonly collapsedStyle: ToolCallCollapsedStyle;
}

export type CodePreviewMessagePresenter<T = unknown> = (
  message: Parameters<MessageRenderer<T>>[0],
  options: CodePreviewMessageOptions,
  theme: Theme,
) => CodePreviewMessage;

/** A message renderer that always draws: a drawing failure falls back to the message's text. */
export type CodePreviewMessageRenderer<T = unknown> = (message: Parameters<MessageRenderer<T>>[0], options: MessageRenderOptions, theme: Theme) => Component;

const decodeContent = Schema.decodeUnknownOption(Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]) }), {
  onExcessProperty: "ignore",
});

/** The message's own text, which a drawing failure shows instead of its frame. */
const fallbackText = (message: unknown): string =>
  escapeControlChars(Fn.pipe(contentText(Option.getOrUndefined(decodeContent(message))?.content), Str.replaceAll("\r\n", "\n")));

const plainMessage = (text: string, outputPad: number): Component => new Text(text, outputPad, 0);

/**
 * Wraps a custom-message presenter so its message draws in the same frame as a settled tool row: the background mode and collapsed style come from the
 * process-wide appearance the latest settings load published when Pi asks for the component, which tool registration also captured. Messages have no duration,
 * so the frame never shows timing. A presenter or body that throws falls back to the message's plain text. In fullscreen mode a left click expands or collapses
 * the one message, as it does a tool row. Presentation only: it never executes anything or acquires resources.
 */
export function withCodePreviewMessageShell<T = unknown>(present: CodePreviewMessagePresenter<T>): CodePreviewMessageRenderer<T> {
  return (message, options, theme) => {
    const policy = sharedPresentation();
    const fallback = () => fallbackText(message);
    const draw = (expanded: boolean): Component => {
      const shown = { ...options, expanded };
      try {
        const presented = present(message, { ...shown, collapsedStyle: policy.toolCallCollapsedStyle }, theme);
        return messageShell(presented, policy, shown, theme, fallback);
      } catch {
        return plainMessage(fallback(), options.outputPad);
      }
    };
    return clickExpandedMessage(message, options.expanded, draw);
  };
}

/**
 * Where a click left each message, and the expansion Pi asked for when it did. Pi keeps a tool row's clicked state itself but rebuilds a message's component on
 * every invalidation, so the state lives here, keyed by the message Pi holds for as long as it shows the row.
 */
const clickedExpansion = new WeakMap<WeakKey, { readonly host: boolean; readonly expanded: boolean }>();

/**
 * A message a left click expands or collapses on its own, as Pi's click does a tool row. The click holds until Pi changes its own expansion (`ctrl+o`), which
 * every row then follows again.
 */
function clickExpandedMessage(message: WeakKey, host: boolean, draw: (expanded: boolean) => Component): Component {
  // Pi moved every row since the click, so the click is spent even when Pi moves them back.
  if (clickedExpansion.get(message)?.host !== host) clickedExpansion.delete(message);
  const expanded = () => clickedExpansion.get(message)?.expanded ?? host;
  let drawn = draw(expanded());
  return {
    render: (width) => drawn.render(width),
    invalidate: () => drawn.invalidate(),
    handleMouse: (event) => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      const next = !expanded();
      clickedExpansion.set(message, { host, expanded: next });
      drawn = draw(next);
      return { handled: true };
    },
  };
}

function messageShell(
  message: CodePreviewMessage,
  policy: SharedPresentation,
  { expanded, outputPad }: MessageRenderOptions,
  theme: Theme,
  fallback: () => string,
): Component {
  const headingState = {};
  const compact = policy.toolCallCollapsedStyle === "compact";
  const bare = compact && !expanded;
  const mode = policy.toolCallBackground;
  let drawn: Component | undefined;
  // The expanded counter follows the collapsed width, before the frame takes its columns.
  let renderWidth: number;

  const cache = lastDraw((width: number) => {
    renderWidth = width;
    try {
      drawn ??= compose();
      return drawn.render(width);
    } catch {
      drawn = undefined;
      return plainMessage(fallback(), outputPad).render(width);
    }
  });

  // A compact heading offers the hidden body even without a declared label.
  function collapsedTag() {
    const declared = message.expandLabel ?? message.summary.expandLabel;
    if (declared !== undefined) return declared && Str.trim(declared) ? declared : undefined;
    if (!compact || !(message.expanded ?? message.collapsed)?.(headingState)) return undefined;
    return Str.toLowerCase(Str.trim(message.bodyLabel ?? "")) || (message.summary.messageIcon === undefined ? "details" : "message");
  }

  function compose() {
    const { collapsedSummary: summary } = planCompactPresentation({ summary: message.summary, phase: "settled", isError: false, expanded });
    const status = compactStatus("settled", summary);
    const title = toolTitle(message.name, message.label, policy.pathIcons);
    const rowInput = { name: toolTitle(message.name, undefined, policy.pathIcons), phase: "settled", summary } as const;
    const layout = (width: number, tag?: string) => {
      if (expanded)
        return compact
          ? layoutExpandedCompactHeading({ ...rowInput, expanded, collapsedWidth: renderWidth, collapsedExpandLabel: collapsedTag() }, theme, width)
          : { rows: wrappedPreviewHeading(title, summary, theme, width), subjectComplete: true };
      const { row, subjectComplete } = compact
        ? layoutTaggedCompactRow(rowInput, theme, width, tag)
        : layoutTaggedHeading(tag, theme, width, (room, minimum) => layoutPreviewHeadingRow(title, summary, false, theme, room, minimum));
      return { rows: [row], subjectComplete };
    };
    const heading = (width: number, tag?: string) => {
      const { rows, subjectComplete } = layout(width, tag);
      recordHeadingSubject(headingState, subjectComplete, rows);
      return [...rows, ...renderCompactIssues(summary.issues, theme, width, expanded, compact || expanded ? ROW_INDENT : "")];
    };

    // A bare compact message draws only its heading and problem lines.
    const present = expanded ? (message.expanded ?? message.collapsed) : message.collapsed;
    const content = bare ? undefined : present?.(headingState);
    const label = Str.trim(message.bodyLabel ?? "") ? message.bodyLabel : message.summary.messageIcon === undefined ? undefined : "Message";
    const body = expanded && content && label ? labeledBeneathWrappedHeading(content, label, headingState) : content;
    const tag = expanded ? undefined : collapsedTag();
    const frame = (): Component => {
      if (!compact && !expanded && mode === "border") {
        const shell = new BorderedToolCall(theme);
        shell.setContent(composeToolComponent(heading), stack(body), {}, statusBorderColor(status, false), undefined);
        shell.setExpandFallback((_, rows) => (showsAffordance(rows) ? undefined : tag));
        return shell;
      }

      // Draw the heading first: the body reads whether its subject was whole.
      // A body's own affordance withdraws the tag, which can only show more.
      const tagged = composeToolComponent((width) => {
        const top = heading(width, tag);
        const rows = body?.render(width) ?? [];
        return [...(tag !== undefined && showsAffordance(rows) ? heading(width) : top), ...rows];
      });
      if (compact || expanded) return tagged;
      const shell = mode === "on" ? new Box(outputPad, 1, (text) => theme.bg(statusBackground(status, false), text)) : stack();
      shell.addChild(tagged);
      return shell;
    };
    const shown = stack(frame());
    for (const attachment of message.attachments ?? []) {
      shown.addChild(new Spacer(1));
      shown.addChild(attachment);
    }
    return shown;
  }

  return {
    render: cache.render,
    invalidate() {
      cache.invalidate();
      drawn?.invalidate();
    },
  };
}

/**
 * A message body whose unlabeled section is labeled beneath a heading that wrapped, as a `bash` result is labeled `Output`: the heading's continuation rows
 * hang at the body's column.
 */
function labeledBeneathWrappedHeading(body: Component, label: string, headingState: WeakKey): Component {
  return {
    render: (width) => drawWithBodyLabel(headingWrapped(headingState) ? label : undefined, () => body.render(width)),
    invalidate: () => body.invalidate(),
  };
}

const ROW_INDENT = "  ";
