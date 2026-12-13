import type { AgentToolResult, Theme, ToolRenderers, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
type HostToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

export type ToolRenderContext<TState, TArgs> = Omit<HostToolRenderContext, "state" | "args"> & { state: TState; args: TArgs };

export type RenderCall<TArgs, TState> = (args: TArgs, theme: Theme, context: ToolRenderContext<TState, TArgs>) => Component;

export type RenderResult<TArgs, TDetails, TState> = (
  result: AgentToolResult<TDetails>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ToolRenderContext<TState, TArgs>,
) => Component;

export interface CodePreviewRenderers<TArgs, TDetails, TState> {
  readonly renderShell?: "default" | "self";
  readonly renderCall?: RenderCall<TArgs, TState>;
  readonly renderResult?: RenderResult<TArgs, TDetails, TState>;
}
