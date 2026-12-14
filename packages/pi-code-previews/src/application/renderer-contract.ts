import type { CompactAnimationScheduler } from "pi-tool-presentation";
import type { SharedPresentation, ToolCallBackgroundMode, ToolCallCollapsedStyle, CodePreviewToolName } from "pi-tool-presentation/settings";

export interface CodePreviewRendererSession {
  readonly appearance?: SharedPresentation;
  readonly historical?: boolean;
  readonly cwd: string;
  readonly scheduleAnimation: CompactAnimationScheduler | undefined;
  readonly mode?: ToolCallBackgroundMode;
  readonly collapsedStyle?: ToolCallCollapsedStyle;
  readonly enabledTools: readonly CodePreviewToolName[];
}

export interface CodePreviewRendererPresentation extends CodePreviewRendererSession {
  readonly selfShell: boolean;
}

export type CodePreviewRendererAppearance = Pick<
  CodePreviewRendererPresentation,
  "appearance" | "historical" | "scheduleAnimation" | "mode" | "collapsedStyle"
> & { readonly selfShell?: boolean };
