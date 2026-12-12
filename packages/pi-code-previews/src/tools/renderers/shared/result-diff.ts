import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Predicate from "effect/Predicate";
import { FullWidthDiffText } from "../../../diff/full-width-text";
import { createSimpleDiff } from "../../../diff/structured";
import { describeDiffContract, diffSummarySeparator, summarizeDiff } from "../../../diff/summary";
import { pathPreviewLanguage } from "./preview-text";
import { diffCounts, diffPreviewLineLimit, formatDiffPreview } from "./diff-preview";
import { captureCodePreviewSessionCapability } from "../../../application/capability";
import { codePreviewSettings } from "../../../config/state";
import { cachedDeferredPreview } from "./cache";
import { previewCacheKey } from "./preview-cache-key";
import type { PreviewContext, RendererState } from "./types";

/**
 * A preview expansion also builds its original fallback and probes its collapsed result for status.
 * Keep the views in independent slots so a probe can't evict the diff that invalidated the row.
 * Schedule only on first draw, so constructing the unused fallback doesn't compute a second full diff.
 */
export function resultDiffPreview(
  { state, invalidate }: PreviewContext,
  path: string,
  theme: Theme,
  change: string | { readonly previous: string; readonly content: string },
  view: "collapsed" | "expanded" | "content",
  editLines?: number,
): Component {
  const owner = captureCodePreviewSessionCapability();
  const settings = codePreviewSettings;
  const edit = Predicate.isString(change);
  const tool = edit ? "edit" : "write";
  const expanded = view !== "collapsed";
  const lines = edit ? settings.editCollapsedLines : settings.writeCollapsedLines;
  const source = edit ? [change] : [change.previous, change.content];
  const key = previewCacheKey(source, path, expanded, theme, lines);
  const render = (active: boolean) => {
    const diff = edit ? change : createSimpleDiff(change.previous, change.content);
    // Only the original write body includes a summary row, and can detect language from content.
    const write = !edit && view !== "content";
    const summary = write ? summarizeDiff(diff) : undefined;
    const header = summary
      ? `${theme.fg("muted", describeDiffContract(summary))}${diffSummarySeparator(theme)}${diffCounts(theme, summary)}\n`
      : "";
    const totalLines = editLines ?? summary?.totalLines ?? summarizeDiff(diff).totalLines;
    const limit = diffPreviewLineLimit(totalLines, expanded, lines);
    const lang = pathPreviewLanguage(path, write ? change.content : undefined);
    const preview = formatDiffPreview(diff, lang, theme, limit, {
      totalLines,
      invalidate,
      highlight: active,
    });
    return new FullWidthDiffText(header + preview, theme, {
      intensity: settings.diffIntensity,
      expanded,
      ...(write && { collapsedRows: settings.writeCollapsedLines + 1 }),
    });
  };
  return lazyPreview(() =>
    cachedDeferredPreview(
      state,
      `${tool}Result:${view}`,
      key,
      edit ? change.length : change.previous.length + change.content.length,
      `Rendering ${tool} diff…`,
      theme,
      render,
      invalidate,
      owner,
    ),
  );
}

function lazyPreview(create: () => Component, hidden?: RendererState): Component {
  let preview: Component | undefined;
  return {
    render: (width) =>
      hidden?.codePreviewResultDiffShown === true ? [] : (preview ??= create()).render(width),
    invalidate: () => preview?.invalidate(),
  };
}

export function unlessResultDiffShown(state: RendererState, create: () => Component): Component {
  return lazyPreview(create, state);
}
