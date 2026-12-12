import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import type { ToolRenderContext } from "../tools/renderers/shared/types";
import { createCompactToolShell, type CompactShellOptions } from "./compact-shell";
import { rowPerState, withSelfBackground } from "./self-background";
import { previewFrame, renderWithPreviewIssues, type PreviewClosing, type PreviewFrame } from "./preview-issues";
import { drawsRows, previewExpandLabel, showsAffordance } from "./expand-affordance";
import { BARE_TAG_RESERVE, tagFirstRow } from "./heading-tag";
import { headingShowedSubject } from "./heading-coverage";
import { previewExpandedSlot, unwrapPreviewExpanded } from "./preview-expanded";
import { Container, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
  borderState,
  type BorderedToolCall,
  frameBorderShell,
  recordedExpandLabel,
  renderWithBorderSlot,
  shouldRenderBorderResultSeparately,
} from "./bordered-tool-call";
import { renderTimedResultFooter, updateToolCallTiming, withLastComponent, type ToolTimingCadence, type ToolTimingDecoration } from "./tool-timing";
import type { ToolCallBackgroundMode, ToolCallCollapsedStyle } from "../config/schema";
import { codePreviewSettings } from "../config/state";

export type ShellRenderBody<TArgs, TState> = (context: ToolRenderContext<TState, TArgs>) => Component;

export interface CodePreviewToolShell<TArgs, TDetails, TState extends object> {
  renderShell: "default" | "self";
  renderCall(
    context: ToolRenderContext<TState, TArgs>,
    theme: Theme,
    render: ShellRenderBody<TArgs, TState>,
    expandedContent?: ShellRenderBody<TArgs, TState>,
  ): Component;
  renderResult(
    context: ToolRenderContext<TState, TArgs>,
    theme: Theme,
    render: ShellRenderBody<TArgs, TState>,
    result: AgentToolResult<TDetails>,
    expandedContent?: ShellRenderBody<TArgs, TState>,
  ): Component;
}

export function createCodePreviewToolShell<TArgs, TDetails, TState extends object>(
  mode: ToolCallBackgroundMode = codePreviewSettings.toolCallBackground,
  compact: CompactShellOptions<TArgs, TDetails, TState>,
  selfShell = false,
  collapsedStyle: ToolCallCollapsedStyle = codePreviewSettings.toolCallCollapsedStyle,
): CodePreviewToolShell<TArgs, TDetails, TState> {
  if (collapsedStyle === "compact") return createCompactToolShell(mode, compact);
  const { compactSummary } = compact;
  const row = rowPerState((context: ToolRenderContext<TState, TArgs>) => {
    const frame = previewFrame(context, compactSummary);
    return { frame, tag: previewHeadingTag(frame) };
  });
  const animateProgress = compact.animateProgress ?? false;
  // Preview bodies draw time-based frames only when they declare animateProgress; otherwise only
  // the elapsed label changes while running.
  const cadence: ToolTimingCadence = animateProgress ? "frame" : "elapsed";
  const timing = {
    scheduleAnimation: compact.scheduleAnimation,
    animateWithoutTiming: animateProgress,
    cadence,
    showShortTiming: compact.showShortTiming ?? false,
  };
  const shell: CodePreviewToolShell<TArgs, TDetails, TState> = {
    renderShell: mode === "on" ? "default" : "self",
    renderCall: (context, theme, body, content) => {
      const { frame, tag } = row(context, theme);
      const closing = mode === "border" ? undefined : tag.call(context, theme);
      const render = (latest: typeof context) => {
        const current = withLastComponent(latest, unwrapPreviewExpanded(latest.lastComponent));
        const original = renderWithPreviewIssues(frame, body, current, theme, closing);
        if (!current.expanded || !content) return original;
        const title = compact.previewTitle ?? compact.name;
        return previewExpandedSlot(frame, current, theme, original, content, body, { name: "call", title });
      };
      if (mode !== "border") {
        // A collapsed body's hidden-content hint names the heading's tag rather than drawing a row.
        const component = context.expanded ? render(context) : renderWithBorderSlot(borderState(context), "call", () => render(context));
        updateToolCallTiming(context, { ...timing, animate: animateProgress, formatLabel: false });
        return component;
      }
      const state = borderState(context);
      const callComponent = renderWithBorderSlot(state, "call", () => render(withLastComponent(context, state.call)));
      const label = updateToolCallTiming(context, timing)?.label;
      state.call = callComponent;
      state.executionStarted = context.executionStarted;
      state.partial = context.isPartial;
      return tag.border(frameBorderShell(context, theme, label));
    },
    renderResult: (context, theme, body, result, content) => {
      const { frame, tag } = row(context, theme);
      frame.record(context, result);
      const label = updateToolCallTiming(context, timing)?.label;
      const expandedTiming = mode === "border" ? undefined : label;
      const render = (latest: typeof context) => {
        const prior = unwrapPreviewExpanded(unwrapCollapsedResult(latest.lastComponent));
        const current = withLastComponent(latest, prior);
        const original = body(current);
        if (!current.expanded || !content) return original;
        return previewExpandedSlot(frame, current, theme, original, content, body, { name: "result", timing: expandedTiming });
      };
      // Expanded composition draws its own timing line at the body column.
      const footer = context.expanded && content ? undefined : label;
      if (mode !== "border")
        return renderWithBorderSlot(borderState(context), "result", () =>
          renderTimedResultFooter(context, theme, (latest) => tag.recordResult(latest, render(latest)), footer, tag.result(context, theme)),
        );
      const state = borderState(context);
      const resultComponent = renderWithBorderSlot(state, "result", () => render(withLastComponent(context, state.result)));
      state.result = resultComponent;
      tag.border(frameBorderShell(context, theme, label));
      return shouldRenderBorderResultSeparately(state, context.isPartial) ? resultComponent : new Container();
    },
  };
  return selfShell && shell.renderShell === "default" ? withSelfBackground(shell) : shell;
}

/** The collapsed call rows each row drew last, which its result slot reads to place the tag. */
const collapsedCallRows = new WeakMap<WeakKey, readonly string[]>();

/**
 * A collapsed result body, which the call slot draws first to decide the row's tag. The result slot, drawn next in the same frame, takes those rows rather than
 * drawing the body again; any later draw draws afresh.
 */
class CollapsedResultBody implements Component {
  readonly body: Component;
  private drawn: { readonly width: number; readonly rows: readonly string[] } | undefined;

  constructor(body: Component) {
    this.body = body;
  }

  /** Draws the body for the call slot and keeps the rows for the result slot's next draw. */
  peek(width: number): readonly string[] {
    const rows = this.body.render(width);
    this.drawn = { width, rows };
    return rows;
  }

  render(width: number): readonly string[] {
    const drawn = this.drawn;
    this.drawn = undefined;
    return drawn?.width === width ? drawn.rows : this.body.render(width);
  }

  handleInput(data: string): void {
    this.body.handleInput?.(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return this.body.handleMouse?.(event);
  }

  invalidate(): void {
    this.drawn = undefined;
    this.body.invalidate();
  }
}

/** A renderer's own prior result body, which the next render receives as `lastComponent`. */
const unwrapCollapsedResult = (component: Component | undefined): Component | undefined =>
  component instanceof CollapsedResultBody ? component.body : component;

/** The collapsed result body each row built last, which its call slot draws to decide the tag. */
const collapsedResultBodies = new WeakMap<WeakKey, CollapsedResultBody>();

/**
 * The shell's expansion tag for a collapsed preview row, `▸ label` or a bare `▸` on the heading's first row: the label a body's hidden-content hint recorded,
 * else the summary's `expandLabel` or what expansion would reveal, unless a row already drew an affordance. The call slot decides it from the rows both slots
 * draw, so a row with a result still shows it on its heading; only a call that draws nothing leaves the tag to its result's first row. Bordered rows label
 * their bottom corner instead.
 */
function previewHeadingTag<TArgs, TDetails, TState extends object>(frame: PreviewFrame<TArgs, TDetails, TState>) {
  const label = (context: ToolRenderContext<TState, TArgs>, above: readonly string[], result: readonly string[] | undefined): string | undefined => {
    if (context.expanded) return undefined;
    const hinted = recordedExpandLabel(borderState(context));
    if (hinted !== undefined) return hinted;
    if (showsAffordance(above)) return undefined;
    const { summary } = frame.issues(context);
    if (!summary) return undefined;
    const shown = result !== undefined && drawsRows(result);
    return previewExpandLabel(summary, frame.currentResult(context), shown);
  };
  // Closures hold the row's state, never a render context, so replaced arguments can be released.
  return {
    call: (context: ToolRenderContext<TState, TArgs>, theme: Theme): PreviewClosing | undefined => {
      if (context.expanded) return undefined;
      const { state } = context;
      return (width) => {
        const current = frame.context;
        const peekResult = () => (frame.currentResult(current) ? (collapsedResultBodies.get(state)?.peek(width) ?? []) : undefined);
        const coverage = headingShowedSubject(state);
        const peeked = peekResult();
        // The heading first keeps room for the tag the result alone calls for; rows that then
        // decide otherwise draw again with the room their tag takes, none when it is withdrawn.
        const expected = label(current, peeked ?? [], peeked);
        const reserve = expected === undefined ? 0 : BARE_TAG_RESERVE;
        return {
          reserve,
          place: (rows) => {
            collapsedCallRows.set(state, rows);
            // The result was peeked before the heading drew; a body that leaves out a subject the
            // heading showed whole draws again once the heading has changed what it reports.
            const result = headingShowedSubject(state) === coverage ? peeked : peekResult();
            if (!drawsRows(rows)) return { rows, reserve };
            const tag = label(current, [...rows, ...(result ?? [])], result);
            return { rows: tagFirstRow(rows, tag, theme, width), reserve: tag === undefined ? 0 : BARE_TAG_RESERVE };
          },
        };
      };
    },
    result: (context: ToolRenderContext<TState, TArgs>, theme: Theme): ToolTimingDecoration | undefined => {
      if (context.expanded) return undefined;
      const { state } = context;
      return (rows, body, width) => {
        const above = collapsedCallRows.get(state) ?? [];
        const current = frame.context;
        if (drawsRows(above)) return rows;
        return tagFirstRow(rows, label(current, [...above, ...body], body), theme, width);
      };
    },
    /** Remembers the collapsed result body the call slot draws to decide the tag. */
    recordResult: (context: ToolRenderContext<TState, TArgs>, body: Component): Component => {
      if (context.expanded) return body;
      const recorded = new CollapsedResultBody(body);
      collapsedResultBodies.set(context.state, recorded);
      return recorded;
    },
    border: (shell: BorderedToolCall) => {
      shell.setExpandFallback((call, result) => {
        const current = frame.context;
        const shown = frame.currentResult(current) ? result : undefined;
        return label(current, [...call, ...result], shown);
      });
      return shell;
    },
  };
}
