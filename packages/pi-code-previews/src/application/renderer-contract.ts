import type { CompactAnimationScheduler } from "pi-tool-presentation";
import type { ToolCallBackgroundMode, ToolCallCollapsedStyle, CodePreviewToolName } from "pi-tool-presentation/settings";

export interface CodePreviewRendererSession {
  readonly cwd: string;
  readonly scheduleAnimation: CompactAnimationScheduler;
  readonly mode?: ToolCallBackgroundMode;
  readonly collapsedStyle?: ToolCallCollapsedStyle;
  readonly enabledTools: readonly CodePreviewToolName[];
}

export interface CodePreviewRendererPresentation extends CodePreviewRendererSession {
  readonly selfShell: boolean;
}

export type CodePreviewRendererAppearance = Pick<CodePreviewRendererPresentation, "scheduleAnimation" | "mode" | "collapsedStyle"> & {
  readonly selfShell?: boolean;
};
