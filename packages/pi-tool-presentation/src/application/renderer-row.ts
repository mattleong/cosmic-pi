import type { AgentToolResult, Theme, ToolRenderers, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { rowPerState, withSelfBackground } from "../preview/self-background";
import { fallbackArguments } from "../tools/data/args";
import { argumentLines } from "../preview/expanded-section";
import { hostValue } from "../shared/untrusted-value";
import { getFallbackResultText } from "../tools/data/results";
import { escapeControlChars } from "../shared/terminal-text";

import type { CodePreviewRenderers, ToolRenderContext } from "../tools/renderers/shared/types";

type PreviewContext = ToolRenderContext<object, unknown>;
type PreviewRenderers = Required<Pick<CodePreviewRenderers<unknown, unknown, object>, "renderCall" | "renderResult">>;

export function rendererFields(renderers: ToolRenderers | undefined): ToolRenderers | undefined {
  if (!renderers) return undefined;
  return {
    ...(renderers.renderShell && { renderShell: renderers.renderShell }),
    ...(renderers.renderCall && { renderCall: renderers.renderCall }),
    ...(renderers.renderResult && { renderResult: renderers.renderResult }),
  };
}

export class RetainedRendererGate {
  live = true;
  ready = false;
  private readonly refreshers = new Set<() => void>();

  subscribe(refresh: () => void): void {
    if (this.live && !this.ready) this.refreshers.add(refresh);
  }

  markReady(): void {
    this.ready = true;
    for (const refresh of this.refreshers) invokeHostCallback(refresh, undefined);
    this.refreshers.clear();
  }

  retire(): void {
    this.live = false;
    this.refreshers.clear();
  }
}
type RetainedRendererOwner = Readonly<Pick<RetainedRendererGate, "live" | "ready" | "subscribe">>;

function nativeBackground(name: string, downstream: ToolRenderers | undefined): ToolRenderers {
  const call: NonNullable<ToolRenderers["renderCall"]> =
    downstream?.renderCall ?? ((args, theme) => argumentLines(theme, fallbackArguments(hostValue(args)), undefined, [theme.fg("toolTitle", theme.bold(name))]));
  const result: NonNullable<ToolRenderers["renderResult"]> =
    downstream?.renderResult ??
    ((value, _options, theme, context) => {
      const output = getFallbackResultText(value.content, context.showImages);
      return output ? new Text(theme.fg("toolOutput", escapeControlChars(output)), 0, 0) : new Container();
    });
  if (downstream?.renderShell === "self") return { renderShell: "self", renderCall: call, renderResult: result };
  const shell = withSelfBackground({
    renderShell: "default",
    renderCall: (context, _theme, render) => render(context),
    renderResult: (context, _theme, render) => render(context),
  });
  return {
    renderShell: "self",
    renderCall: (args, theme, context) => shell.renderCall(context, theme, (current) => call(args, theme, current)),
    renderResult: (value, options, theme, context) => shell.renderResult(context, theme, (current) => result(value, options, theme, current), value),
  };
}

// A retained row owns exactly one renderer state and two stable slots. The owner may
// supply the final renderer after Pi has mounted either slot, even result first.
function retainedRow(owner: RetainedRendererOwner, fallback: ToolRenderers, select: () => ToolRenderers | undefined): PreviewRenderers {
  type Slot = "call" | "result";
  let renderers = fallback;
  let adopted = false;
  let state: object | undefined;
  let context: PreviewContext | undefined;
  let theme: Theme | undefined;
  let args: unknown;
  let output: { value: AgentToolResult<unknown>; options: ToolRenderResultOptions } | undefined;
  const bodies: Record<Slot, Component | undefined> = { call: undefined, result: undefined };
  const stale = { call: true, result: true };

  const refresh = (through: Slot = "result") => {
    if (!context || !theme) return;
    state ??= { ...context.state };
    if (!adopted && owner.ready && owner.live) {
      adopted = true;
      const initial = context;
      const selected = select();
      if (selected) {
        renderers = selected;
        state = { ...initial.state };
        bodies.call = bodies.result = undefined;
      }
      stale.call = stale.result = true;
    }
    const redrawResult = through === "result" && stale.result;
    if (!stale.call && !redrawResult) return;
    const current = { ...context, state };
    if (stale.call) {
      stale.call = false;
      const call = renderers.renderCall;
      if (call) bodies.call = call(args, theme, { ...current, lastComponent: bodies.call });
    }
    if (!redrawResult) return;
    stale.result = false;
    const result = renderers.renderResult;
    if (result && output?.value && output.options) {
      const options = { ...output.options, expanded: current.expanded, isPartial: current.isPartial };
      bodies.result = result(output.value, options, theme, { ...current, lastComponent: bodies.result });
    }
  };

  owner.subscribe(() => {
    try {
      refresh();
    } finally {
      context?.invalidate();
    }
  });

  const slot = (key: Slot): Component => ({
    render(width) {
      refresh();
      return bodies[key]?.render(width) ?? [];
    },
    handleMouse(event) {
      refresh();
      return bodies[key]?.handleMouse?.(event);
    },
    invalidate() {
      bodies[key]?.invalidate();
      stale[key] = true;
    },
  });
  const call = slot("call");
  const result = slot("result");
  return {
    renderCall(input, style, next) {
      args = input;
      theme = style;
      context = next;
      stale.call = true;
      refresh("call");
      return call;
    },
    renderResult(value, options, style, next) {
      args = next.args;
      output = { value, options };
      theme = style;
      context = next;
      stale.result = true;
      refresh();
      return result;
    },
  };
}

export function retainedCodePreviewRenderers(
  name: string,
  downstream: ToolRenderers | undefined,
  owner: RetainedRendererOwner,
  select: () => ToolRenderers | undefined,
): ToolRenderers {
  const fallback = nativeBackground(name, downstream);
  const row = rowPerState(() => retainedRow(owner, fallback, select));
  return {
    renderShell: "self",
    renderCall: (args, theme, context) => row(context, theme).renderCall(args, theme, context),
    renderResult: (value, options, theme, context) => row(context, theme).renderResult(value, options, theme, context),
  };
}
