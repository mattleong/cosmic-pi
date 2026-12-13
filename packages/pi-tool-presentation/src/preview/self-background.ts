import * as Fn from "effect/Function";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { ToolRenderContext } from "../tools/renderers/shared/types";
import { Box, type Component } from "@earendil-works/pi-tui";
import type { CompactStatus } from "../tools/compact-summary";
import type { CodePreviewToolShell } from "./tool-shell";

/** Pi's tool-row background for a row's strongest status. */
export function statusBackground(status: CompactStatus, isPartial: boolean): "toolErrorBg" | "toolPendingBg" | "toolSuccessBg" {
  if (status === "error") return "toolErrorBg";
  return isPartial || status === "cancelled" || status === "uncertain" || status === "attention" || status === "queued" || status === "paused"
    ? "toolPendingBg"
    : "toolSuccessBg";
}

export function rowPerState<TArgs, TState extends object, Row>(create: (context: ToolRenderContext<TState, TArgs>, theme: Theme) => Row) {
  const rows = new WeakMap<object, Row>();
  return (context: ToolRenderContext<TState, TArgs>, theme: Theme): Row => {
    const current = rows.get(context.state);
    if (current) return current;
    const row = create(context, theme);
    rows.set(context.state, row);
    return row;
  };
}

export const resultStandIn = (row: Component, callMounted: () => boolean): Component => ({
  render: (width) => (callMounted() ? [] : row.render(width)),
  handleMouse: (event) => (callMounted() ? undefined : row.handleMouse?.(event)),
  invalidate: () => {
    if (!callMounted()) row.invalidate();
  },
});

export function withSelfBackground<TArgs, TDetails, TState extends object>(
  shell: CodePreviewToolShell<TArgs, TDetails, TState>,
): CodePreviewToolShell<TArgs, TDetails, TState> {
  type Context = ToolRenderContext<TState, TArgs>;
  type Slots = { call?: Component; result?: Component };
  const row = Fn.memoize((_state: TState) => {
    let context: Context;
    let theme: Theme;
    const slots: Slots = {};
    const box = new Box(1, 1, (text) => theme.bg(context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg", text));
    const call: Component = { render: (width) => box.render(width), handleMouse: (event) => box.handleMouse(event), invalidate: () => box.invalidate() };
    const result = resultStandIn(call, () => slots.call !== undefined);
    return (slot: keyof typeof slots, next: Context, style: Theme, draw: (current: Context) => Component) => {
      slots[slot] = draw({ ...next, lastComponent: slots[slot] });
      context = next;
      theme = style;
      box.clear();
      if (slots.call) box.addChild(slots.call);
      if (slots.result) box.addChild(slots.result);
      return slot === "call" ? call : result;
    };
  });
  return {
    renderShell: "self",
    renderCall: (context, theme, render, content) => row(context.state)("call", context, theme, (current) => shell.renderCall(current, theme, render, content)),
    renderResult: (context, theme, render, result, content) =>
      row(context.state)("result", context, theme, (current) => shell.renderResult(current, theme, render, result, content)),
  };
}
