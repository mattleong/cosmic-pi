import type { Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { escapeControlChars } from "../../../shared/terminal-text";
import { toolStatusLine } from "pi-cosmic-ui/tool";

export function renderResultPrelude(
  theme: Theme,
  { isPartial, expanded }: ToolRenderResultOptions,
  loading: string,
  error?: string,
): Component | undefined {
  if (isPartial) return new Text(toolStatusLine(theme, "running", loading), 0, 0);
  return error === undefined ? undefined : renderPreviewError(theme, expanded, error);
}

export function renderPreviewError(theme: Theme, expanded: boolean, errorText: string): Component {
  return expanded && errorText
    ? new Text(theme.fg("error", escapeControlChars(errorText)), 0, 0)
    : new Container();
}
