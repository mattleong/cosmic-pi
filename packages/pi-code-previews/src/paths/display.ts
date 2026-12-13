import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { escapeControlChars } from "../shared/terminal-text";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";

/** Paint a sanitized path after elision so escape sequences never enter the path cutter. */
export function paintPath(path: string, theme: Pick<Theme, "fg">): string {
  const parts = /^(.*\/)([^/]+\/?)$/u.exec(path);
  const dir = parts?.[1] ?? "";
  const name = Fn.pipe(path, Str.slice(dir.length));
  return (dir ? theme.fg("muted", dir) : "") + theme.fg("text", name);
}

export function renderDisplayPath(path: string, cwd: string, theme: Theme, fallback = "…"): string {
  const displayPath = formatDisplayPath(path, cwd) || fallback;
  return paintPath(escapeControlChars(displayPath), theme);
}
