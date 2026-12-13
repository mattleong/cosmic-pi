import * as Arr from "effect/Array";
import type { ExtensionAPI, SourceInfo, ToolInfo } from "@earendil-works/pi-coding-agent";

export interface PreviewHostTools {
  readonly tools: ReadonlyMap<string, ToolInfo>;
  readonly nativeManager: boolean;
  readonly previewSource: SourceInfo | undefined;
}

export function capturePreviewHostTools(pi: ExtensionAPI, anchorCommand = "code-previews"): PreviewHostTools {
  const tools = new Map<string, ToolInfo>();
  const repeated = new Set<string>();
  for (const tool of pi.getAllTools()) {
    if (tools.has(tool.name)) repeated.add(tool.name);
    tools.set(tool.name, tool);
  }
  for (const name of repeated) tools.delete(name);
  const commands = pi.getCommands();
  const managers = Arr.filter(commands, (command) => command.name === "mcp");
  const anchors = Arr.filter(commands, (command) => command.name === anchorCommand && command.source === "extension");
  return {
    tools,
    previewSource: anchors.length === 1 ? anchors[0]?.sourceInfo : undefined,
    nativeManager: managers.length === 1 && managers[0]?.sourceInfo?.source === "builtin" && managers[0]?.sourceInfo?.path === "builtin:mcp",
  };
}

export function isSameExtensionSource(tool: ToolInfo | undefined, source: SourceInfo | undefined): boolean {
  const owner = tool?.sourceInfo;
  return (
    owner !== undefined &&
    source !== undefined &&
    source.source !== "builtin" &&
    owner.source === source.source &&
    owner.path === source.path &&
    owner.scope === source.scope &&
    owner.origin === source.origin
  );
}
