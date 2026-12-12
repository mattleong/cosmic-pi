import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";

import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { FullWidthDiffText } from "../../diff/full-width-text";
import { createSnippetDiff } from "../../diff/structured";
import { diffSummarySeparator, summarizeDiff, type DiffSummary } from "../../diff/summary";
import { renderDisplayPath } from "../../paths/display";
import { showingFooter } from "../../preview/format";
import { renderHiddenPreviewExpandHint } from "../../preview/bordered-tool-call";
import { codePreviewSettings } from "../../config/state";
import type { CodePreviewSettings } from "../../config/schema";
import { captureCodePreviewSessionCapability } from "../../application/capability";
import { getWriteDiffGuard } from "../../write/diff";
import { getEditPreviewOperations, getPathArg, type EditPreviewOperation } from "../data/args";
import { getEditDiff, getTextContent } from "../data/results";
import { renderCodePreviewToolTitle } from "../presentation";
import { cachedDeferredPreview } from "./shared/cache";
import type { EditProposedDiff, PreviewRenderers, RendererState } from "./shared/types";
import { previewCacheKey } from "./shared/preview-cache-key";
import { pathPreviewLanguage } from "./shared/preview-text";
import {
  diffCounts,
  diffPreviewLineLimit,
  diffSkippedNote,
  formatDiffPreview,
} from "./shared/diff-preview";
import { resultDiffPreview, setResultDiffShown, unlessResultDiffShown } from "./shared/result-diff";
import { editDiffShowsOperations } from "./shared/edit-diff-coverage";
import { renderPreviewError } from "./shared/result-prelude";
import { previewHeadingText } from "../../preview/heading-wrap";
import { countLabel } from "pi-cosmic-core/display";
import { drawsExpandedHeading, previewIssuesSlot } from "../../preview/preview-issues";
import { hostObject } from "../../shared/untrusted-value";

const COLLAPSED_EDIT_BLOCKS = 3;

export function editPreviewRenderers(cwd: string): PreviewRenderers {
  return {
    renderCall(args, theme, renderContext) {
      const { state, expanded, invalidate } = renderContext;
      const input = hostObject(args);
      const path = getPathArg(input);
      const operations = getEditPreviewOperations(input);
      const operationsSource = editOperationsSource(operations);
      if (state.editArgsPath !== path || state.editArgsExactSource !== operationsSource) {
        state.editArgsPath = path;
        state.editArgsExactSource = operationsSource;
        state.editSummaryText = undefined;
      }

      // The expanded heading is captured from a collapsed call, alongside a collapsed result probe.
      const expandedHeading = drawsExpandedHeading(renderContext);
      const title = `${renderCodePreviewToolTitle("edit", theme)} ${renderDisplayPath(path, cwd, theme)}`;
      const separator = diffSummarySeparator(theme);
      const preview = new Container();
      preview.addChild(
        previewHeadingText(() => {
          const summary = state.editSummaryText;
          if (!Predicate.isString(summary) || !summary) return title;
          const limit = expandedHeading ? "" : (state.editSummaryLimit ?? "");
          return title + separator + summary + limit;
        }),
      );
      preview.addChild(previewIssuesSlot(renderContext));
      if (!renderContext.argsComplete || operations.length === 0) return preview;

      if (!expanded && !codePreviewSettings.editDiffPreview) {
        preview.addChild(renderHiddenPreviewExpandHint({ state }, theme, "proposed edit"));
        return preview;
      }

      const previewKey = previewCacheKey(
        [operationsSource],
        path,
        expanded,
        theme,
        codePreviewSettings.editCollapsedLines,
      );
      const settings = codePreviewSettings;
      const owner = captureCodePreviewSessionCapability();
      const render = (active: boolean) =>
        renderEditCallPreview(
          operations,
          proposedDiffs(state, operationsSource),
          path,
          expanded,
          theme,
          settings,
          active,
          invalidate,
        );
      const proposal = () =>
        cachedDeferredPreview(
          state,
          "editCallPreview",
          previewKey,
          Arr.reduce(
            operations,
            0,
            (total, { oldText, newText }) => total + oldText.length + newText.length,
          ),
          "Rendering proposed edit diff…",
          theme,
          render,
          invalidate,
          owner,
        );
      preview.addChild(unlessResultDiffShown(state, proposal));
      return preview;
    },

    renderResult: (result, { expanded, isPartial }, theme, renderContext) => {
      setResultDiffShown(renderContext.state, false);
      renderContext.state.editSummaryLimit = undefined;
      if (isPartial) return new Text(theme.fg("warning", "Editing…"), 0, 0);

      const firstText = getTextContent(result.content);
      if (renderContext.isError) {
        renderContext.state.editSummaryText = undefined;
        return renderPreviewError(theme, expanded, firstText);
      }

      const diff = getEditDiff(hostObject(result.details));
      if (!diff) {
        renderContext.state.editSummaryText = theme.fg("muted", "no diff");
        return new Container();
      }

      const input = hostObject(renderContext.args);
      const filePath = getPathArg(input);
      const summary = summarizeDiff(diff);
      const hidePreview = !expanded && !codePreviewSettings.editDiffPreview;
      const limit = hidePreview
        ? summary.totalLines
        : diffPreviewLineLimit(
            summary.totalLines,
            expanded,
            codePreviewSettings.editCollapsedLines,
          );
      renderContext.state.editSummaryText = formatEditSummary(summary, theme);
      if (summary.totalLines > limit)
        renderContext.state.editSummaryLimit =
          diffSummarySeparator(theme) +
          theme.fg("muted", `showing ${limit}/${summary.totalLines} diff lines`);
      if (hidePreview) {
        const callHint = renderContext.argsComplete && getEditPreviewOperations(input).length > 0;
        return callHint
          ? new Container()
          : renderHiddenPreviewExpandHint(renderContext, theme, "diff");
      }
      // Expanded rows keep the proposal unless the applied diff shows every requested line.
      setResultDiffShown(
        renderContext.state,
        !expanded || editDiffShowsOperations(diff, getEditPreviewOperations(input)),
      );
      const { invalidate } = renderContext;
      const settings = codePreviewSettings;
      const render = (active: boolean) =>
        new FullWidthDiffText(
          formatDiffPreview(diff, pathPreviewLanguage(filePath), theme, limit, {
            totalLines: summary.totalLines,
            invalidate,
            highlight: active,
          }),
          theme,
          { intensity: settings.diffIntensity, expanded },
        );
      return resultDiffPreview(
        renderContext,
        "edit",
        expanded ? "expanded" : "collapsed",
        [diff],
        filePath,
        theme,
        render,
      );
    },
  };
}

function editOperationsSource(operations: EditPreviewOperation[]): string {
  return JSON.stringify(Arr.map(operations, ({ oldText, newText }) => [oldText, newText]));
}

function proposedDiffs(state: RendererState, source: string): Array<EditProposedDiff | undefined> {
  const cached = state.editProposedDiffs;
  if (cached?.source === source && Arr.isArray(cached.diffs)) return cached.diffs;
  const diffs: Array<EditProposedDiff | undefined> = [];
  state.editProposedDiffs = { source, diffs };
  return diffs;
}

function proposeDiff({ oldText, newText }: EditPreviewOperation): EditProposedDiff {
  const guard = getWriteDiffGuard(oldText, newText);
  if (guard) return { kind: "skipped", guard };
  const diff = createSnippetDiff(oldText, newText);
  return { kind: "diff", diff, summary: summarizeDiff(diff) };
}

function renderEditCallPreview(
  operations: EditPreviewOperation[],
  diffs: Array<EditProposedDiff | undefined>,
  path: string,
  expanded: boolean,
  theme: Theme,
  settings: CodePreviewSettings,
  active: boolean,
  invalidate?: () => void,
): FullWidthDiffText {
  const lang = pathPreviewLanguage(path);
  const shown = expanded ? operations.length : Math.min(operations.length, COLLAPSED_EDIT_BLOCKS);
  const collapsedLines = settings.editCollapsedLines;
  const blockLimit =
    operations.length > 1 && collapsedLines !== "all"
      ? Math.max(8, Math.floor(collapsedLines / shown))
      : collapsedLines;
  const sections: string[] = [];
  let complete = shown === operations.length;
  let additions = 0;
  let removals = 0;

  for (const [index, operation] of operations.slice(0, shown).entries()) {
    if (operations.length > 1)
      sections.push(theme.fg("muted", `Proposed edit ${index + 1}/${operations.length}`));
    const proposed = (diffs[index] ??= proposeDiff(operation));
    if (proposed.kind === "skipped") {
      complete = false;
      sections.push(diffSkippedNote(theme, proposed.guard));
      continue;
    }
    const { diff, summary } = proposed;
    additions += summary.additions;
    removals += summary.removals;
    const limit = diffPreviewLineLimit(summary.totalLines, expanded, blockLimit);
    sections.push(
      formatDiffPreview(diff, lang, theme, limit, {
        totalLines: summary.totalLines,
        invalidate,
        proposed: true,
        highlight: active,
      }),
    );
  }

  const counts = complete ? ` ${diffCounts(theme, { additions, removals })}` : "";
  const blocks =
    operations.length > 1 ? theme.fg("muted", ` · ${operations.length} edit blocks`) : "";
  let text = `${theme.fg("muted", "proposed edit")}${counts}${blocks}\n${Arr.join(sections, "\n")}`;
  if (shown < operations.length)
    text += showingFooter(theme, operations.length - shown, "edit block");
  return new FullWidthDiffText(text, theme, { intensity: settings.diffIntensity, expanded });
}

function formatEditSummary(summary: DiffSummary, theme: Theme): string {
  const separator = diffSummarySeparator(theme);
  return `${theme.fg("muted", countLabel(summary.hunks, "hunk"))}${separator}${diffCounts(theme, summary)}`;
}
