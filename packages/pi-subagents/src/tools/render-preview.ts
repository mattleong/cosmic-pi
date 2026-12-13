import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import * as Preview from "pi-tool-presentation";
import { composeToolComponent, renderExpansionAffordance, renderToolHeader, toolRunningLine, type ToolHeader } from "pi-cosmic-ui/tool";
import { countLabel } from "pi-cosmic-core/display";
import { COLLAPSED_AGENT_TEXT_ROWS, agentTextLines, expandedFactDetails, indentedBody } from "../ui/agent-text.ts";
import { clipToWidth } from "pi-cosmic-ui/manager";

/**
 * A preview listing keeps one extra entry if it saves an omission row. A persisted listing can still lack entries on expansion; don't offer to expand those
 * again.
 */
export const listingRows = <T>(
  theme: Theme,
  expanded: boolean,
  entries: readonly T[],
  noun: string,
  render: (item: T, width: number, theme: Theme, expanded: boolean) => string[],
  total = entries.length,
) => {
  const shown = expanded || entries.length <= COLLAPSED_AGENT_TEXT_ROWS + 1 ? entries : entries.slice(0, COLLAPSED_AGENT_TEXT_ROWS);
  const hidden = total - shown.length;
  return (width: number) => {
    const lines = Arr.flatMap(shown, (item) => render(item, width, theme, expanded));
    if (hidden > 0) {
      const count = countLabel(hidden, `more ${noun}`);
      lines.push(clipToWidth(expanded ? theme.fg("dim", `… ${count}`) : renderExpansionAffordance(count, false, theme), width));
    }
    return lines;
  };
};

type ListingRows = (width: number) => string[];
const listBody = (lines: ListingRows) => composeToolComponent((width) => lines(Math.max(1, width)));

/** A labelled list of glyph-led rows, then each run's technical facts. A wait's totals precede its list. */
export const expandedList = (theme: Theme, label: string, rows: ListingRows | undefined, facts: readonly string[], totals?: ListingRows) =>
  Preview.expandedBody(
    totals && indentedBody(theme, listBody(totals)),
    rows && Preview.expandedSection(theme, label, listBody(rows)),
    expandedFactDetails(theme, facts),
  );

type ExpandedContent<State> = NonNullable<Preview.CodePreviewShellOptions<unknown, unknown, State>["expandedContent"]>;
export type RowResultRenderer<State> = NonNullable<ExpandedContent<State>["renderResult"]>;

type PreviewRenderContext = Readonly<{ state: unknown; expanded: boolean; executionStarted: boolean; isPartial: boolean; isError: boolean }>;

type RenderCall<Params extends TSchema, State> = NonNullable<ToolDefinition<Params, unknown, State>["renderCall"]>;

/** A tool heading that wraps rather than clips, its continuation rows hanging beneath it. */
export const previewHeading = (header: ToolHeader, theme: Theme): Component =>
  Preview.previewHeadingText(() => renderToolHeader({ ...header, title: Preview.toolTitle("agent_read", header.title) }, theme));

/** A call Pi rejected for malformed JSON arrives as `{}`, so its heading names only the tool. */
export const rejectionAwareCall =
  <Params extends TSchema, State>(label: string, renderCall: RenderCall<Params, State>): RenderCall<Params, State> =>
  (args, theme, context) =>
    Preview.isRejectedEmptyCall(context) ? previewHeading({ title: Str.toLowerCase(label) }, theme) : renderCall(args, theme, context);

/**
 * A failure's expanded body. Pi's own argument rejection is stated by its issue, so, as for a rejected builtin, only the arguments it echoed remain, and only
 * when the call shows none of its own (malformed JSON arrives as `{}`).
 */
const isArgumentRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

export const errorSection = (theme: Theme, text: string, args?: unknown): Component => {
  const callHasArguments = isArgumentRecord(args) && Rec.keys(args).length > 0;
  const received = Preview.receivedArguments(text);
  if (received === undefined) return Preview.expandedSection(theme, "Error", new Text(theme.fg("toolOutput", text), 0, 0));
  return received && !callHasArguments ? Preview.expandedSection(theme, "Received arguments", new Text(theme.fg("error", received), 0, 0)) : new Container();
};

export const previewCall = (
  theme: Theme,
  context: PreviewRenderContext,
  heading: Component,
  message?: { label: string | undefined; text: string | undefined; running?: (theme: Theme) => string },
): Component => {
  const container = new Container();
  container.addChild(heading);
  if (message) {
    // The slot tells the shell where the heading ends and the author's words begin.
    container.addChild(Preview.previewIssuesSlot(context));
    const { label, text } = message;
    if (label !== undefined)
      container.addChild(
        context.expanded
          ? Preview.expandedAuthoredText(theme, label, text)
          : composeToolComponent((width) => agentTextLines(text, width, theme, { expanded: false })),
      );
  }
  if (context.executionStarted && context.isPartial) container.addChild(new Text((message?.running ?? toolRunningLine)(theme), 0, 0));
  return container;
};

export const textResultBody = (
  theme: Theme,
  text: string,
  state: {
    readonly expanded: boolean;
    readonly isError: boolean;
    /** The call's arguments, which a failure's body then needn't repeat. */
    readonly args?: unknown;
  },
  collapsedLines: number,
): Component => {
  if (!text) return new Container();
  if (state.isError) return state.expanded ? errorSection(theme, text, state.args) : new Container();
  // Expanded, the text indents beneath the heading like every expanded body.
  if (state.expanded) return indentedBody(theme, new Text(theme.fg("toolOutput", text), 0, 0));
  const lines = Str.split(text, "\n");
  if (lines.length <= collapsedLines + 1) return new Text(theme.fg("toolOutput", text), 0, 0);
  return new Text(
    Arr.join(
      [
        theme.fg("toolOutput", Arr.join(lines.slice(0, collapsedLines), "\n")),
        renderExpansionAffordance(countLabel(lines.length - collapsedLines, "more line"), false, theme),
      ],
      "\n",
    ),
    0,
    0,
  );
};
