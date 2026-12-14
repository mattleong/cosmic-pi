import * as Arr from "effect/Array";
import * as Str from "effect/String";
import type { AgentToolResult, Theme, ToolDefinition, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { toolTitle } from "./presentation";
import { fallbackArguments } from "./data/args";
import { argumentLines } from "../preview/expanded-section";
import { hostValue, type HostValue } from "../shared/untrusted-value";
import { getFallbackResultText } from "./data/results";
import type { ToolCallBackgroundMode, ToolCallCollapsedStyle } from "../config/schema";
import { bindRenderPolicy } from "../preview/presentation-policy";
import { sharedPresentation, type SharedPresentation } from "../config/state";
import { createCodePreviewToolShell } from "../preview/tool-shell";
import { escapeControlChars } from "../shared/terminal-text";
import type { CompactAnimationScheduler, CompactSummaryProvider } from "./compact-summary";
import type { CodePreviewRenderers, RenderCall, RenderResult, ToolRenderContext } from "./renderers/shared/types";
import { nonEmptyText } from "../shared/helpers";

export interface CodePreviewShellOptions<TArgs = unknown, TDetails = unknown, TState = unknown> {
  appearance?: SharedPresentation;
  historical?: boolean;
  mode?: ToolCallBackgroundMode;

  collapsedStyle?: ToolCallCollapsedStyle;

  selfShell?: boolean;

  preserveSelfShell?: boolean;

  compactSummary?: CompactSummaryProvider<TArgs, TDetails, TState>;

  expandedContent?: { renderCall?: RenderCall<Partial<TArgs>, TState>; renderResult?: RenderResult<Partial<TArgs>, TDetails, TState> };

  showShortTiming?: boolean;

  animateProgress?: boolean;

  scheduleAnimation?: CompactAnimationScheduler | undefined;

  displayName?: string | undefined;
}

type ToolArgs<TParams extends ToolDefinition["parameters"]> = Parameters<ToolDefinition<TParams>["execute"]>[1];

export function withCodePreviewShell<
  TParams extends ToolDefinition["parameters"],
  TDetails,
  TState extends object,
  TTool extends ToolDefinition<TParams, TDetails, TState>,
>(tool: ToolDefinition<TParams, TDetails, TState> & TTool, options: CodePreviewShellOptions<ToolArgs<TParams>, TDetails, TState> = {}): TTool {
  const renderers = withCodePreviewRenderers<ToolArgs<TParams>, TDetails, TState>({ name: tool.name, label: tool.label }, tool, options);
  return renderers === tool ? tool : { ...tool, ...renderers };
}

export function withCodePreviewRenderers<TArgs, TDetails, TState extends object>(
  identity: { readonly name: string; readonly label?: string },
  renderers: CodePreviewRenderers<TArgs, TDetails, TState>,
  options: CodePreviewShellOptions<TArgs, TDetails, TState> = {},
): CodePreviewRenderers<TArgs, TDetails, TState> {
  const appearance = options.appearance ?? sharedPresentation();
  if ((options.preserveSelfShell ?? true) && renderers.renderShell === "self" && (options.collapsedStyle ?? appearance.toolCallCollapsedStyle) !== "compact")
    return renderers;
  const historical = options.historical === true;
  const policy = bindRenderPolicy({ appearance, historical });
  const shell = createCodePreviewToolShell<TArgs, TDetails, TState>(
    options.mode ?? appearance.toolCallBackground,
    {
      name: nonEmptyText(options.displayName) ?? toolTitle(identity.name, undefined, appearance.pathIcons),
      timingEnabled: appearance.toolCallTiming,
      previewTitle: nonEmptyText(identity.label) ?? nonEmptyText(options.displayName),
      animateProgress: options.animateProgress,
      showShortTiming: options.showShortTiming,
      scheduleAnimation: historical ? undefined : options.scheduleAnimation,
      compactSummary: options.compactSummary ?? (() => undefined),
    },
    options.selfShell,
    options.collapsedStyle ?? appearance.toolCallCollapsedStyle,
  );
  const renderCall: RenderCall<TArgs, TState> =
    renderers.renderCall ?? ((args, theme, context) => renderFallbackToolCall(identity, theme, context.expanded ? hostValue(args) : undefined));
  const renderResult: RenderResult<TArgs, TDetails, TState> = renderers.renderResult ?? renderFallbackToolResult;
  const { renderCall: expandedCall, renderResult: expandedResult } = options.expandedContent ?? {};
  return {
    renderShell: shell.renderShell,
    renderCall(args, theme, context) {
      const call = callBody<TArgs, TState>(args, theme);
      return policy.draw(() =>
        shell.renderCall({ ...context, lastComponent: policy.original(context.lastComponent) }, theme, call(renderCall), expandedCall && call(expandedCall)),
      );
    },
    renderResult(result, resultOptions, theme, context) {
      const call = resultBody<TArgs, TDetails, TState>(result, resultOptions, theme);
      return policy.draw(() =>
        shell.renderResult(
          { ...context, lastComponent: policy.original(context.lastComponent) },
          theme,
          call(renderResult),
          result,
          expandedResult && call(expandedResult),
        ),
      );
    },
  };
}

// Keep the body closures outside the adapter's scope: a retained slot must never keep the host
// context and its chain of previous components alive.
const callBody =
  <TArgs, TState>(args: TArgs, theme: Theme) =>
  (render: RenderCall<TArgs, TState>) =>
  (current: ToolRenderContext<TState, TArgs>) =>
    render(args, theme, current);
const resultBody =
  <TArgs, TDetails, TState>(result: AgentToolResult<TDetails>, resultOptions: ToolRenderResultOptions, theme: Theme) =>
  (render: RenderResult<TArgs, TDetails, TState>) =>
  (current: ToolRenderContext<TState, TArgs>) =>
    // A collapsed probe of an expanded row needs collapsed options too.
    render(result, current.expanded === resultOptions.expanded ? resultOptions : { ...resultOptions, expanded: current.expanded }, theme, current);

function renderFallbackToolCall(tool: { readonly name: string; readonly label?: string }, theme: Theme, expandedArgs: HostValue | undefined): Component {
  return argumentLines(theme, fallbackArguments(expandedArgs), "muted", [theme.fg("toolTitle", theme.bold(nonEmptyText(tool.label) ?? tool.name))]);
}

function renderFallbackToolResult<TArgs, TDetails, TState>(
  result: AgentToolResult<TDetails>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ToolRenderContext<TState, TArgs>,
): Component {
  const output = getFallbackResultText(result.content, context.showImages);
  if (!output) return new Container();
  const color = context.isError ? "error" : options.isPartial ? "warning" : "toolOutput";
  const text = Arr.join(
    Arr.map(Str.split(output, "\n"), (line) => theme.fg(color, escapeControlChars(line))),
    "\n",
  );
  return new Text(text, 0, 0);
}
