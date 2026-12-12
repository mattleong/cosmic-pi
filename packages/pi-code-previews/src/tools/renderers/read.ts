import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { stack } from "./shared/components";
import { renderDisplayPath } from "../../paths/display";
import { codePreviewSettings } from "../../config/state";
import { escapeControlChars } from "../../shared/terminal-text";
import { getPathArg, getReadLineRange } from "../data/args";
import { getTextContent } from "../data/results";
import { renderCodePreviewToolTitle } from "../presentation";
import { captureCodePreviewSessionCapability } from "../../application/capability";
import { cachedDeferredPreview } from "./shared/cache";
import { previewCacheKey } from "./shared/preview-cache-key";
import { pathPreviewLanguage, renderContentPreview } from "./shared/preview-text";
import { readResultBody } from "./shared/read-result";
import { renderResultPrelude } from "./shared/result-prelude";
import type { PreviewContext, PreviewRenderers } from "./shared/types";
import { previewHeadingText } from "../../preview/heading-wrap";
import { renderHiddenPreviewExpandHint } from "../../preview/bordered-tool-call";
import { hostObject } from "../../shared/untrusted-value";

export function readPreviewRenderers(cwd: string): PreviewRenderers {
  return {
    renderCall(args, theme) {
      const input = hostObject(args);
      const path = getPathArg(input);
      const range = getReadLineRange(input);
      // The language comes from the path here, which the heading already shows.
      let text = `${renderCodePreviewToolTitle("read", theme)} ${renderDisplayPath(path, cwd, theme)}`;
      if (range) text += theme.fg("warning", range);
      return previewHeadingText(() => text);
    },

    renderResult(result, options, theme, renderContext) {
      const { expanded } = options;
      const error = renderContext.isError ? getTextContent(result.content) : undefined;
      const prelude = renderResultPrelude(theme, options, "Reading…", error);
      if (prelude) return prelude;

      return readBody(result, theme, renderContext, expanded ? "expanded" : "collapsed");
    },
  };
}

export function readBody(result: AgentToolResult<unknown>, theme: Theme, context: PreviewContext, view: "expanded" | "collapsed" | "content") {
  const input = hostObject(context.args);
  const body = readResultBody(result, input);
  const full = view === "content";
  const expanded = view !== "collapsed";
  if (body.kind === "image") {
    if (full) return new Text(escapeControlChars(body.text), 0, 0);
    const image = Fn.pipe(body.text, Str.replace(/^Read image file/i, "image"));
    return new Text(theme.fg("dim", escapeControlChars(image)), 0, 0);
  }
  // The oversized-line issue's detail already states Pi's notice.
  if (body.kind === "oversized") return expanded ? stack() : renderHiddenPreviewExpandHint(context, theme, "details");
  if (!expanded && !codePreviewSettings.readContentPreview) return renderHiddenPreviewExpandHint(context, theme, "content");

  const { content, firstLine } = body;
  const path = getPathArg(input);
  const lines = codePreviewSettings.readCollapsedLines;
  const { state, invalidate } = context;
  const key = full ? [content, path, firstLine, theme] : [...previewCacheKey([content], path, expanded, theme, lines), firstLine];
  // Collapsed previews highlight only their visible lines, so only full files are deferred.
  return cachedDeferredPreview(
    state,
    full ? "readExpandedContent" : "readResultPreview",
    key,
    full ? content.length + path.length : expanded ? content.length : 0,
    full ? "Rendering…" : "Rendering file…",
    theme,
    (active) =>
      renderContentPreview({
        content,
        theme,
        invalidate,
        firstLine,
        limit: expanded ? 0 : lines,
        lang: active ? pathPreviewLanguage(path, content) : undefined,
        ...(!full && { emptyLabel: "Empty file", skipHighlightLabel: "Syntax highlighting skipped for large file" }),
      }),
    invalidate,
    captureCodePreviewSessionCapability(),
  );
}
