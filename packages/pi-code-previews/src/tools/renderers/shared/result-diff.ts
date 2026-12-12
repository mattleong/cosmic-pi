import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import { captureCodePreviewSessionCapability } from "../../../application/capability";
import { codePreviewSettings } from "../../../config/state";
import { cachedDeferredPreview } from "./cache";
import { previewCacheKey } from "./preview-cache-key";
import type { RendererState, ToolRenderContext } from "./types";

/**
 * A preview expansion also builds its original fallback and probes its collapsed result for status.
 * Keep the views in independent slots so a probe can't evict the diff that invalidated the row.
 * Schedule only on first draw, so constructing the unused fallback doesn't compute a second full diff.
 */
export function resultDiffPreview(
  { state, invalidate }: Pick<ToolRenderContext<RendererState, unknown>, "state" | "invalidate">,
  tool: "edit" | "write",
  view: "collapsed" | "expanded" | "content",
  source: readonly string[],
  path: string,
  theme: Theme,
  render: (active: boolean) => Component,
): Component {
  const owner = captureCodePreviewSessionCapability();
  const limit =
    tool === "edit"
      ? codePreviewSettings.editCollapsedLines
      : codePreviewSettings.writeCollapsedLines;
  const key = previewCacheKey(source, path, view !== "collapsed", theme, limit);
  const create = () =>
    cachedDeferredPreview(
      state,
      `${tool}Result:${view}`,
      key,
      Arr.reduce(source, 0, (size, text) => size + text.length),
      `Rendering ${tool} diff…`,
      theme,
      render,
      invalidate,
      owner,
    );
  let preview: Component | undefined;
  return {
    render: (width) => (preview ??= create()).render(width),
    invalidate: () => preview?.invalidate(),
  };
}

const RESULT_DIFF_SHOWN = "codePreviewResultDiffShown";

export function setResultDiffShown(state: RendererState, shown: boolean): void {
  state[RESULT_DIFF_SHOWN] = shown;
}

export function unlessResultDiffShown(state: RendererState, create: () => Component): Component {
  let content: Component | undefined;
  return {
    render(width) {
      if (state[RESULT_DIFF_SHOWN] === true) return [];
      content ??= create();
      return content.render(width);
    },
    invalidate() {
      content?.invalidate();
    },
  };
}
