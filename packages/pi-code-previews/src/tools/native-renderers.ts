import type { Component } from "@earendil-works/pi-tui";
import type { CodePreviewRendererAppearance } from "../application/renderer-contract";
import type { CompactSummaryProvider } from "./compact-summary";
import { withCodePreviewRenderers } from "./cooperative-tools";
import type { PreviewRenderers, RendererState } from "./renderers/shared/types";

// Native bodies can be drawn alone, as a collapsed probe for an expanded heading, or inside
// the shell's content-only expansion. Only the last leaves headings and state lines to the shell.
type View = "collapsed" | "expanded" | "content";
type NativeSlots = {
  [Slot in keyof PreviewRenderers]: (...args: [...Parameters<PreviewRenderers[Slot]>, View]) => Component;
};

export function nativeRenderers(
  name: string,
  appearance: CodePreviewRendererAppearance,
  {
    renderCall,
    renderResult,
    ...options
  }: NativeSlots & { compactSummary: CompactSummaryProvider<unknown, unknown, RendererState>; displayName?: string; showShortTiming?: boolean },
) {
  const slots = (content: boolean): PreviewRenderers => {
    const view = (expanded: boolean) => (content ? "content" : expanded ? "expanded" : "collapsed");
    return {
      renderCall: (args, theme, context) => renderCall(args, theme, context, view(context.expanded)),
      renderResult: (result, opts, theme, context) => renderResult(result, opts, theme, context, view(opts.expanded)),
    };
  };
  return withCodePreviewRenderers({ name }, slots(false), { ...appearance, ...options, animateProgress: true, expandedContent: slots(true) });
}
