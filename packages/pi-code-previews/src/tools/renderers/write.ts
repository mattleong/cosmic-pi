import * as Predicate from "effect/Predicate";

import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import {
  captureCodePreviewSessionCapability,
  hasCodePreviewSessionCapability,
} from "../../application/capability";
import { renderDisplayPath } from "../../paths/display";
import { metadata } from "../../preview/format";
import { countContentLines } from "../../preview/line-counts";
import { hiddenPreviewExpandHintForShell } from "../../preview/bordered-tool-call";
import { codePreviewSettings } from "../../config/state";
import { hostObject, ownField } from "../../shared/untrusted-value";
import { escapeControlChars } from "../../shared/terminal-text";
import { detectPreviewLanguage } from "../../syntax/language";
import { getPathArg, stringArg } from "../data/args";
import { getTextContent } from "../data/results";
import { renderCodePreviewToolTitle } from "../presentation";
import { executeWriteWithPreview } from "../../write/preview-execution";
import { cachedPreview } from "./shared/cache";
import { previewCacheKey } from "./shared/preview-cache-key";
import {
  argumentsStreaming,
  headingLanguageFact,
  renderContentPreview,
} from "./shared/preview-text";
import { diffSkippedNote } from "./shared/diff-preview";
import { resultDiffPreview, unlessResultDiffShown } from "./shared/result-diff";
import { writeDiffShowsContent } from "./shared/edit-diff-coverage";
import { renderPreviewError } from "./shared/result-prelude";
import { previewHeadingText } from "../../preview/heading-wrap";
import type { PreviewRenderers } from "./shared/types";
import { writeDiffPlan } from "./shared/write-result";
import { countLabel, formatBytes } from "pi-cosmic-core/display";
import { previewIssuesSlot } from "../../preview/preview-issues";

export function createWritePreviewTool(cwd: string) {
  const originalWrite = createWriteToolDefinition(cwd);

  const { renderCall: _renderCall, renderResult: _renderResult, ...definition } = originalWrite;
  return {
    ...definition,
    execute(...args: Parameters<typeof originalWrite.execute>) {
      const [toolCallId, params, signal, , ctx] = args;
      const input = hostObject(params);
      const path = getPathArg(input);
      const content = ownField(input, "content");
      if (!path || !Predicate.isString(content) || !hasCodePreviewSessionCapability())
        return originalWrite.execute(...args);
      return executeWriteWithPreview(toolCallId, path, content, cwd, signal, ctx);
    },
  };
}

export function writePreviewRenderers(cwd: string): PreviewRenderers {
  return {
    renderCall(args, theme, renderContext) {
      const { state, expanded, invalidate } = renderContext;
      const input = hostObject(args);
      const path = getPathArg(input);
      const content = stringArg(input, "content");
      const detected = detectPreviewLanguage({ path, content });
      const lang = detected?.language;
      const title = `${renderCodePreviewToolTitle("write", theme)} ${renderDisplayPath(path, cwd, theme)}`;
      const details = [
        formatBytes(Buffer.byteLength(content, "utf8")),
        countLabel(countContentLines(content), "line"),
        headingLanguageFact(detected),
      ];
      // A new file needs no fact: an overwrite is told apart by the diff beneath it.
      const header = title + metadata(theme, details);
      const container = new Container();
      container.addChild(previewHeadingText(() => header));
      container.addChild(previewIssuesSlot(renderContext));
      if (!expanded && !codePreviewSettings.writeContentPreview) {
        const hint = hiddenPreviewExpandHintForShell({ state }, theme, "content");
        if (hint) container.addChild(new Text(hint, 0, 0));
        return container;
      }
      const collapsedLines = codePreviewSettings.writeCollapsedLines;
      const owner = captureCodePreviewSessionCapability();
      const streaming = argumentsStreaming(renderContext);
      const previewKey = [
        ...previewCacheKey([content], path, expanded, theme, collapsedLines),
        streaming,
      ];
      const preview = () =>
        cachedPreview(state, "writeCallPreview", previewKey, () =>
          renderContentPreview({
            content,
            limit: expanded ? 0 : collapsedLines,
            lang:
              !streaming && owner !== undefined && owner === captureCodePreviewSessionCapability()
                ? lang
                : undefined,
            theme,
            invalidate,
            emptyLabel: "Empty content",
            skipHighlightLabel: "Syntax highlighting skipped for large content",
          }),
        );
      container.addChild(unlessResultDiffShown(state, preview));
      return container;
    },

    renderResult: (result, { expanded }, theme, renderContext) => {
      const { state } = renderContext;
      state.codePreviewResultDiffShown = false;
      if (renderContext.isError)
        return renderPreviewError(theme, expanded, getTextContent(result.content));
      const path = getPathArg(hostObject(renderContext.args));
      const plan = writeDiffPlan(renderContext, hostObject(result.details));
      if (plan.kind === "skipped")
        return plan.measured
          ? new Text(theme.fg("muted", `diff skipped: ${escapeControlChars(plan.reason)}`), 0, 0)
          : new Container();
      if (plan.kind === "unknown") return new Container();
      if (plan.kind === "unchanged") return new Text(theme.fg("muted", "no changes"), 0, 0);
      if (!expanded && !codePreviewSettings.writeContentPreview) return new Container();
      if (plan.kind === "guarded") return new Text(diffSkippedNote(theme, plan.guard), 0, 0);
      // Expanded rows keep the written content unless the diff shows every line of it.
      state.codePreviewResultDiffShown =
        !expanded || writeDiffShowsContent(plan.previous, plan.content);
      return resultDiffPreview(
        renderContext,
        path,
        theme,
        plan,
        expanded ? "expanded" : "collapsed",
      );
    },
  };
}
