import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { Text } from "@earendil-works/pi-tui";
import { captureCodePreviewSessionCapability } from "../../application/capability";
import { renderDisplayPath } from "../../paths/display";
import { metadata, previewFooter, trimSingleTrailingNewline } from "../../preview/format";
import { renderHiddenPreviewExpandHint } from "../../preview/bordered-tool-call";
import { previewHeadingText } from "../../preview/heading-wrap";
import { codePreviewSettings } from "../../config/state";
import { escapeControlChars } from "../../shared/terminal-text";
import { hostObject } from "../../shared/untrusted-value";
import { shouldSkipHighlight } from "../../syntax/render";
import { numericArg, stringArg } from "../data/args";
import { getTextContent } from "../data/results";
import { PATH_LIST_EMPTY_OUTPUT } from "../builtin-result-detail";
import { parseGrepOutputLine, renderGrepOutputLines } from "../grep-render";
import { createPathListRenderer } from "../path-list-render";
import { renderCodePreviewToolTitle } from "../presentation";
import { cachedDeferredPreview } from "./shared/cache";
import { previewCacheKey } from "./shared/preview-cache-key";
import { collapsedLimit, splitListingNotice, withAgentNotes } from "./shared/output-notice";
import { renderSelectedOutputLines } from "./shared/preview-text";
import { renderResultPrelude } from "./shared/result-prelude";
import type { PreviewRenderers } from "./shared/types";

const LISTINGS = {
  find: { loading: "Finding…", empty: PATH_LIST_EMPTY_OUTPUT.find, label: "paths" },
  ls: { loading: "Listing…", empty: PATH_LIST_EMPTY_OUTPUT.ls, label: "entries" },
  grep: { loading: "Searching…", empty: "No matches found", label: "output" },
};

export function pathListPreviewRenderers(
  tool: keyof typeof LISTINGS,
  cwd: string,
): PreviewRenderers {
  const { loading, empty, label } = LISTINGS[tool];
  const grep = tool === "grep";
  const owner = grep ? captureCodePreviewSessionCapability() : undefined;
  return {
    renderCall(args, theme) {
      const input = hostObject(args);
      const pattern = stringArg(input, "pattern");
      const path = stringArg(input, "path") || ".";
      const glob = grep && stringArg(input, "glob");
      const limit = numericArg(input, "limit");
      const query = grep ? `/${escapeControlChars(pattern)}/` : escapeControlChars(pattern || "*");
      const search =
        tool === "ls" ? "" : `${theme.fg("accent", query)} ${theme.fg("muted", "in")} `;
      const text =
        `${renderCodePreviewToolTitle(tool, theme)} ${search}${renderDisplayPath(path, cwd, theme)}` +
        metadata(theme, [
          glob ? escapeControlChars(glob) : undefined,
          limit ? `limit ${limit}` : undefined,
        ]);
      return previewHeadingText(() => text);
    },

    renderResult(result, options, theme, context) {
      const { expanded } = options;
      const output = trimSingleTrailingNewline(getTextContent(result.content));
      const prelude = renderResultPrelude(
        theme,
        options,
        loading,
        context.isError ? output : undefined,
      );
      if (prelude) return prelude;
      const enabled = codePreviewSettings[`${tool}ResultPreview`];
      if (!expanded && !enabled) return renderHiddenPreviewExpandHint(context, theme, label);
      if (!output || output === empty) {
        const message =
          tool === "ls" ? "Empty directory" : output || (grep ? empty : "No files found");
        return new Text(theme.fg("muted", message), 0, 0);
      }

      const { lines, notice } = splitListingNotice(Str.split(output, "\n"));
      const notes = expanded ? notice : undefined;
      const { args, state, invalidate } = context;
      const input = hostObject(args);
      const collapsed = grep
        ? codePreviewSettings.grepCollapsedLines
        : codePreviewSettings.pathListCollapsedLines;
      const limit = expanded ? lines.length : collapsed;
      // Register the tag while the shell is building the body, before deferred highlighting.
      const withLimit = expanded
        ? Fn.identity
        : collapsedLimit(context, theme, tool, {
            details: hostObject(result.details),
            args: input,
            notice,
            offered: limit > 0 && lines.length > limit,
          });
      if (!grep) {
        if (!enabled) {
          const plain = Arr.map(lines, (line) => theme.fg("toolOutput", escapeControlChars(line)));
          return withAgentNotes(new Text(Arr.join(plain, "\n"), 0, 0), theme, notes);
        }
        const list = createPathListRenderer(lines, cwd, theme, codePreviewSettings.pathIcons);
        const noun =
          tool === "ls" ? { singular: "entry", plural: "entries" } : { singular: "path" };
        const text = renderSelectedOutputLines(list.lines, limit, theme, noun, list.renderChunk);
        return withAgentNotes(new Text(withLimit(text), 0, 0), theme, notes);
      }

      // Hidden rows are matches, unless context lines are shown among them.
      const noun = Arr.some(lines, (line) => parseGrepOutputLine(line)?.kind === "context")
        ? { singular: "line" }
        : { singular: "match", plural: "matches" };
      const skip = shouldSkipHighlight(output);
      const render = (active: boolean) => {
        const text = renderSelectedOutputLines(lines, limit, theme, noun, (chunk) =>
          renderGrepOutputLines(Arr.join(chunk, "\n"), theme, input, invalidate, active && !skip),
        );
        const footer = skip
          ? previewFooter(theme, "Syntax highlighting skipped for large grep output")
          : "";
        return new Text(withLimit(text) + footer, 0, 0);
      };
      // A retained row may first draw after session replacement. Only full output is deferred.
      const preview = cachedDeferredPreview(
        state,
        "grepResultPreview",
        [...previewCacheKey([output], "", expanded, theme, collapsed), args],
        expanded ? output.length : 0,
        "Rendering matches…",
        theme,
        render,
        invalidate,
        owner,
      );
      return withAgentNotes(preview, theme, notes);
    },
  };
}
