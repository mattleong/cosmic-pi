export { renderingHistory } from "./src/preview/presentation-policy";
export { answerToolRendererLookups } from "./src/application/renderer-lookup";
export { RetainedRendererGate, rendererFields, retainedCodePreviewRenderers } from "./src/application/renderer-row";
export { previewScheduleEffect } from "./src/application/scheduler";
export { type PreviewHostTools, capturePreviewHostTools, isSameExtensionSource } from "./src/boundary/host-tool-renderers";
export { renderDisplayPath } from "./src/paths/display";
export { isAffordanceRow, showsAffordance } from "./src/preview/affordance-row";
export { FACT_CUT_SLACK } from "./src/preview/compact-header";
export { compactSingleLine } from "./src/preview/compact-row";
export { previewBodiesShowContent } from "./src/preview/expand-affordance";
export { expandedLines } from "./src/preview/expanded-section";
export { headingIsOwnCall, headingWrapped } from "./src/preview/heading-coverage";
export { takeHeadingRoom, wrapCommandLine } from "./src/preview/heading-wrap";
export { lastDraw } from "./src/preview/last-draw";
export { drawsExpandedHeading } from "./src/preview/preview-issues";
export { TIMING_VISIBLE_MS, getCodePreviewAnimationFrame } from "./src/preview/tool-timing";
export { expandPreviewTabs, hashString, isToolOutputNoticeLine, nonEmptyText } from "./src/shared/helpers";
export {
  escapeLineControlChars,
  injectVisibleRanges,
  matchSgrSequence,
  replaceSgrSequences,
  wrapAnsiToWidth,
  wrapIndentedLine,
} from "./src/shared/terminal-text";
export {
  type HostContainer,
  HostContainerSchema,
  type HostObject,
  type HostValue,
  hostContainer,
  hostObject,
  hostValue,
  ownField,
  ownObject,
} from "./src/shared/untrusted-value";
export { errorIssue, infoIssue, warningIssue } from "./src/tools/compact-issues";
export { isSafeCompactSummary } from "./src/tools/compact-summary-schema";
export { renderCodePreviewToolTitle } from "./src/tools/presentation";
export { hiddenWhen, lazyPreview, stack } from "./src/tools/renderers/shared/components";
export { errnoMessage } from "./src/tools/system-diagnostics";
export type { ToolRenderContext, CodePreviewRenderers, RenderCall, RenderResult } from "./src/tools/renderers/shared/types";
export { getFallbackResultText } from "./src/tools/data/results";
