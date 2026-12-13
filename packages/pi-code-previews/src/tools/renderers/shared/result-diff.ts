import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Predicate from "effect/Predicate";
import { FullWidthDiffText } from "../../../diff/full-width-text";
import { createSimpleDiff } from "../../../diff/structured";
import { describeDiffContract, diffSummarySeparator, summarizeDiff } from "../../../diff/summary";
import { getEditPreviewOperations, getPathArg } from "../../data/args";
import { hostObject } from "../../../shared/untrusted-value";
import { editDiffShowsOperations, writeDiffShowsContent } from "./edit-diff-coverage";
import { pathPreviewLanguage } from "./preview-text";
import { diffCounts, diffPreviewLineLimit, formatDiffPreview } from "./diff-preview";
import { captureCodePreviewSessionCapability } from "../../../application/capability";
import { codePreviewSettings } from "../../../config/state";
import { lazyPreview, hiddenWhen } from "./components";
import { cachedDeferredPreview } from "./cache";
import { previewCacheKey } from "./preview-cache-key";
import type { PreviewContext, RendererState } from "./types";

/**
 * A preview expansion also builds its original fallback and probes its collapsed result for status. Keep the views in independent slots so a probe can't evict
 * the diff that invalidated the row. Schedule only on first draw, so constructing the unused fallback doesn't compute a second full diff.
 */
export function resultDiffPreview(
  { state, invalidate, args }: PreviewContext,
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
  const input = hostObject(args);
  const path = getPathArg(input);
  // Expanded rows keep the proposal unless the applied diff shows every requested line.
  const covered =
    !expanded || (edit ? editDiffShowsOperations(change, getEditPreviewOperations(input)) : writeDiffShowsContent(change.previous, change.content));
  if (view === "content") state.codePreviewCallShownByResult = covered;
  else state.codePreviewResultDiffShown = covered;
  const lines = edit ? settings.editCollapsedLines : settings.writeCollapsedLines;
  const source = edit ? [change] : [change.previous, change.content];
  const key = previewCacheKey(source, path, expanded, theme, lines);
  const render = (active: boolean) => {
    const diff = edit ? change : createSimpleDiff(change.previous, change.content);
    // Only the original write body includes a summary row, and can detect language from content.
    const write = !edit && view !== "content";
    const summary = write ? summarizeDiff(diff) : undefined;
    const header = summary ? `${theme.fg("muted", describeDiffContract(summary))}${diffSummarySeparator(theme)}${diffCounts(theme, summary)}\n` : "";
    const totalLines = editLines ?? summary?.totalLines ?? summarizeDiff(diff).totalLines;
    const limit = diffPreviewLineLimit(totalLines, expanded, lines);
    const lang = pathPreviewLanguage(path, write ? change.content : undefined);
    const foldContext = edit && !expanded && lines !== "all" && totalLines <= limit;
    const preview = formatDiffPreview(diff, lang, theme, limit, { totalLines, invalidate, highlight: active, foldContext });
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

export function unlessResultDiffShown(state: RendererState, create: () => Component): Component {
  return hiddenWhen(lazyPreview(create), () => state.codePreviewResultDiffShown === true);
}
