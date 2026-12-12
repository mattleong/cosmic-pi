import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import type { ToolRenderContext } from "../tools/renderers/shared/types";
import { Box, Text, type Component } from "@earendil-works/pi-tui";
import * as Schema from "effect/Schema";
import { lastDraw } from "./last-draw";
import { stack } from "../tools/renderers/shared/components";
import { argumentLines } from "./expanded-section";
import { composeToolComponent } from "pi-cosmic-ui/tool";
import type { ToolCallBackgroundMode } from "../config/schema";
import { codePreviewSettings } from "../config/state";
import { escapeControlChars } from "../shared/terminal-text";
import { fallbackArguments } from "../tools/data/args";
import { hostObject, hostValue } from "../shared/untrusted-value";
import { getFallbackResultText } from "../tools/data/results";
import * as Summary from "../tools/compact-summary";
import { BorderedToolCall, borderState, renderWithBorderSlot, statusBorderColor } from "./bordered-tool-call";
import { renderCompactIssues } from "./compact-issues";
import { layoutExpandedCompactHeading } from "./compact-row";
import { recordHeadingCounter, recordHeadingSubject, recordOwnCallHeading } from "./heading-coverage";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { renderCompactToolCall } from "./compact-tool-call";
import { compactExpandLabel } from "./expand-affordance";
import { planCompactPresentation } from "../tools/compact-presentation";
import { compactPhase, compactPresentationInput } from "./preview-issues";
import { resultStandIn, rowPerState, statusBackground } from "./self-background";
import { getCodePreviewAnimationFrame, updateToolCallTiming, type ToolCallTiming } from "./tool-timing";
import type { CodePreviewToolShell, ShellRenderBody } from "./tool-shell";
import { CompactSlots, CompactSlotDrawFailure, type CompactSlot } from "./compact-slots";

const isSlotDrawFailure = Schema.is(CompactSlotDrawFailure);

export interface CompactShellOptions<TArgs, TDetails, TState> {
  name: string;
  /** The preview style's expanded heading title; defaults to `name`. */
  previewTitle?: string | undefined;
  compactSummary: Summary.CompactSummaryProvider<TArgs, TDetails, TState>;
  scheduleAnimation?: Summary.CompactAnimationScheduler | undefined;
  animateProgress?: boolean | undefined;
  showShortTiming?: boolean | undefined;
}

export function createCompactToolShell<TArgs, TDetails, TState extends object>(
  mode: ToolCallBackgroundMode,
  options: CompactShellOptions<TArgs, TDetails, TState>,
): CodePreviewToolShell<TArgs, TDetails, TState> {
  type Context = ToolRenderContext<TState, TArgs>;
  type Render = ShellRenderBody<TArgs, TState>;
  type SlotBodies = { original: Render; content: Render | undefined };
  const row = rowPerState((initial: Context, initialTheme) => {
    let context = initial;
    let theme = initialTheme;
    const bodies: Partial<Record<CompactSlot, SlotBodies>> = {};
    const slots = new CompactSlots<TArgs, TDetails, TState>();
    let recorded: AgentToolResult<TDetails> | undefined;
    let resultPartial: boolean | undefined;
    let timing: ToolCallTiming | undefined;
    let display: Component | undefined;
    let bounds: { height: number; width: number } | undefined;
    // The width the collapsed row would get, which the expanded heading's counter follows.
    let renderWidth: number;
    const currentResult = () => (resultPartial === context.isPartial ? recorded : undefined);
    const plan = lastDraw((_settings: typeof codePreviewSettings) => {
      const current = currentResult();
      const phase = compactPhase(current, context);
      const provider = options.compactSummary;
      const input = compactPresentationInput(provider, phase, current, context);
      const presented = planCompactPresentation(input);
      if (presented.summary) return { phase, ...presented };
      const argumentsOnly = { ...context, isError: false, isPartial: true };
      const { summary } = compactPresentationInput(provider, "pending", undefined, argumentsOnly);
      const heading = Summary.resolveCompactSummary(summary, "pending", false);
      return { phase, ...planCompactPresentation({ ...input, summary: undefined, heading }) };
    });
    type Plan = ReturnType<typeof plan.render>;
    // Both headings use the collapsed label, timing and counter budget.
    const rowInput = ({ phase, collapsedSummary }: Plan) => ({
      name: options.name,
      phase,
      summary: collapsedSummary,
      duration: timing?.duration,
      elapsedMs: timing?.elapsedMs,
      timingEnabled: codePreviewSettings.toolCallTiming,
      expandLabel: compactExpandLabel(collapsedSummary, phase, currentResult(), hostObject(context.args)),
    });
    const collapsed = lastDraw((value: Plan, width: number, animationFrame: number) =>
      renderCompactToolCall({ ...rowInput(value), animationFrame }, theme, width),
    );

    function expandedHeading(value: Plan, summary: Summary.CompactSummary): Component {
      const { expandLabel, ...input } = rowInput(value);
      const current = context;
      const style = theme;
      return composeToolComponent((width) => {
        const heading = { ...input, summary, expanded: true, collapsedWidth: renderWidth, collapsedExpandLabel: expandLabel };
        const { rows, subjectComplete, counter } = layoutExpandedCompactHeading(
          { ...heading, animationFrame: getCodePreviewAnimationFrame(current) },
          style,
          width,
        );
        recordHeadingSubject(current.state, subjectComplete, rows);
        // A compact heading is never the tool's own preview call, even after a style change.
        recordOwnCallHeading(current.state, false);
        recordHeadingCounter(current.state, counter === undefined ? undefined : stripTerminalControls(counter));
        return rows;
      });
    }

    function fallback(slot: CompactSlot, current: Context): Component {
      if (slot === "call")
        return argumentLines(theme, fallbackArguments(hostValue(current.args)), "muted", [theme.fg("toolTitle", escapeControlChars(options.name))]);
      const output = getFallbackResultText(currentResult()?.content ?? [], context.showImages);
      return new Text(theme.fg(current.isError ? "error" : "toolOutput", escapeControlChars(output)), 0, 0);
    }

    function renderDetails(hasResult: boolean, value: Plan, reuse = false): Component {
      const { summary } = value;
      const status = Summary.compactStatus(value.phase, value.collapsedSummary);
      const { call, result } = bodies;
      const content = Boolean(summary && (call?.content ?? result?.content));
      const slot = (name: CompactSlot, body: SlotBodies | undefined) => {
        const current = context;
        const only = content && body?.content !== undefined;
        const render = only ? body.content : body?.original;
        const build = () => render && slots.construct(name, only, render, current, () => fallback(name, current), reuse);
        return mode === "border" ? renderWithBorderSlot(borderState(current), name, build) : build();
      };
      const callBody = slot("call", call);
      const resultBody = slot("result", hasResult ? result : undefined);
      const issues = composeToolComponent((width) => renderCompactIssues(summary?.issues, theme, width, true));
      const callSection = content && summary ? stack(expandedHeading(value, summary), issues, callBody) : stack(callBody);
      const details = stack(content ? undefined : issues, resultBody);
      const label = content ? undefined : timing?.label;
      const style = theme;
      if (mode === "border") {
        const shell = new BorderedToolCall(style);
        shell.setContent(callSection, details, borderState(context), statusBorderColor(status, context.isPartial), label);
        return shell;
      }
      const background = statusBackground(status, context.isPartial);
      const shell = mode === "on" ? new Box(1, 1, (text) => style.bg(background, text)) : stack();
      shell.addChild(callSection);
      shell.addChild(details);
      if (label !== undefined) shell.addChild(new Text(style.fg("muted", label), 0, 0));
      return shell;
    }

    function forget() {
      display = undefined;
      bounds = undefined;
      plan.invalidate();
      collapsed.invalidate();
    }

    const call: Component = {
      render(width) {
        const current = currentResult();
        const value = plan.render(codePreviewSettings);
        if (!context.expanded) {
          bounds = undefined;
          return collapsed.render(value, width, getCodePreviewAnimationFrame(context));
        }
        renderWidth = width;
        display ??= renderDetails(current !== undefined, value);
        for (;;) {
          try {
            const rows = display.render(width);
            bounds = { height: rows.length, width };
            return rows;
          } catch (error) {
            if (!isSlotDrawFailure(error)) throw error;
            display = renderDetails(current !== undefined, value, true);
          }
        }
      },
      handleMouse(event) {
        if (!bounds || bounds.width !== event.width || event.y < 0 || event.y >= bounds.height) return undefined;
        return display?.handleMouse?.({ ...event, height: bounds.height });
      },
      invalidate() {
        forget();
        slots.invalidate();
      },
    };
    const standIn = resultStandIn(call, () => bodies.call !== undefined);
    return (slot: CompactSlot, next: Context, style: Theme, original: Render, content?: Render, output?: AgentToolResult<TDetails>) => {
      bodies[slot] = { original, content };
      if (slot === "result") {
        recorded = output;
        resultPartial = next.isPartial;
      }
      slots.update(next, recorded);
      context = next;
      theme = style;
      forget();
      timing = updateToolCallTiming(context, {
        animateWithoutTiming: (!context.expanded || options.animateProgress === true) && !context.isError,
        scheduleAnimation: options.scheduleAnimation,
        showShortTiming: options.showShortTiming,
      });
      return slot === "call" ? call : standIn;
    };
  });
  return {
    renderShell: "self",
    renderCall: (context, theme, render, content) => row(context, theme)("call", context, theme, render, content),
    renderResult: (context, theme, render, result, content) => row(context, theme)("result", context, theme, render, content, result),
  };
}
