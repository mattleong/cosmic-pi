import type { ToolRenderContext, CodePreviewRenderers, HostObject } from "pi-tool-presentation/rendering";
export type { ToolRenderContext, CodePreviewRenderers, RenderCall, RenderResult } from "pi-tool-presentation/rendering";
import type { DiffSummary } from "../../../diff/summary";

export type EditProposedDiff =
  | { readonly kind: "diff"; readonly diff: string; readonly summary: DiffSummary }
  | { readonly kind: "skipped"; readonly guard: "size" | "complexity" };

export interface RendererState {
  editArgsPath?: string;
  editArgsExactSource?: string;
  editSummaryText?: string | undefined;
  editSummaryLimit?: string | undefined;
  editProposedDiffs?: { readonly source: string; readonly diffs: Array<EditProposedDiff | undefined> };
  codePreviewWriteBeforeSnapshot?: HostObject | undefined;
  codePreviewResultDiffShown?: boolean;
  codePreviewCallShownByResult?: boolean;
  codePreviewCommandShown?: boolean;
  codePreviewTimingStartedAt?: number | undefined;
  codePreviewTimingEndedAt?: number | undefined;
  codePreviewAnimationFrame?: number;
}

export type PreviewContext = ToolRenderContext<RendererState, unknown>;

export type PreviewRenderers = Required<Pick<CodePreviewRenderers<unknown, unknown, RendererState>, "renderCall" | "renderResult">>;
