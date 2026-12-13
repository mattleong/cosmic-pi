import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { renderExpansionAffordance } from "pi-cosmic-ui/tool";
import { countLabel } from "pi-cosmic-core/display";
import { codePreviewSettings } from "../config/state";
import type { DiffWordEmphasis } from "../config/schema";
import { expandPreviewTabs } from "../shared/helpers";
import { escapeControlChars, injectVisibleRanges } from "../shared/terminal-text";
import { splitLinesLimited } from "../shared/text-lines";
import { isLightShikiTheme, renderWithShiki } from "../syntax/render";
import { DIFF_ADD_MARKER, DIFF_REMOVE_MARKER, diffLineNumberWidth, diffLineRuns, formatDiffLineNumber, parseDiffLine, type ParsedDiffLine } from "./parse";
import { emphasizedChangedPairs } from "./word/change-block";
import type { TextRange } from "./word/types";

type DiffView = "numbered" | "proposed" | "folded";

export function renderSyntaxHighlightedDiff(
  diff: string,
  lang: string | undefined,
  theme: Theme,
  limit: number,
  invalidate?: () => void,
  view: DiffView = "numbered",
): string {
  return renderDiff(diff, theme, limit, view, codePreviewSettings.wordEmphasis, lang, invalidate);
}

export function renderPlainDiff(diff: string, theme: Theme, limit: number, view: DiffView = "numbered"): string {
  return renderDiff(diff, theme, limit, view, "off");
}

function renderDiff(diff: string, theme: Theme, limit: number, view: DiffView, wordEmphasis: DiffWordEmphasis, lang?: string, invalidate?: () => void): string {
  // One extra line tells a separator that ends the diff from one the limit cut off.
  const fetched = splitLinesLimited(diff, limit + 1);
  const truncated = fetched.length > limit;
  const lines = truncated ? fetched.slice(0, limit) : fetched;
  const parsedLines = Arr.map(lines, parseDiffLine);
  const lineNumberWidth = view === "proposed" ? 0 : diffLineNumberWidth(parsedLines);
  const highlighted = lang ? highlightDiffLineRuns(parsedLines, lang, invalidate) : [];
  const emphasis = new Map<number, TextRange[]>();
  for (const pair of emphasizedChangedPairs(parsedLines, wordEmphasis))
    emphasis.set(pair.removedIndex, pair.ranges.removed).set(pair.addedIndex, pair.ranges.added);
  const rows: string[] = [];
  const folds = view === "folded" ? contextFolds(parsedLines) : undefined;
  let shift = 0;
  for (let index = 0; index < lines.length; index++) {
    const hidden = folds?.get(index);
    if (hidden) {
      const indent = Fn.pipe(" ", Str.repeat(lineNumberWidth + 2));
      rows.push(indent + renderExpansionAffordance(countLabel(hidden, "unchanged line"), false, theme));
      index += hidden - 1;
      continue;
    }
    const parsed = parsedLines[index];
    if (parsed) {
      if (parsed.kind !== " ") shift += parsed.kind === "+" ? 1 : -1;
      rows.push(renderDiffParsedLine(parsed, highlighted[index], theme, lineNumberWidth, emphasis.get(index)));
      continue;
    }
    const safe = escapeControlChars(lines[index] ?? "");
    const trimmed = Str.trim(safe);
    if (trimmed !== "...") {
      rows.push(renderSeparator(safe, trimmed, theme));
      continue;
    }
    // The file's length isn't in the diff, so a gap that ends it has nothing to count.
    if (!truncated && index === lines.length - 1) continue;
    const previous = index === 0 ? 0 : newFileLine(parsedLines[index - 1], shift);
    const next = newFileLine(parsedLines[index + 1], shift);
    const count = next !== undefined && previous !== undefined && next - previous >= 2 ? countLabel(next - previous - 1, "unchanged line") : "unchanged lines";
    // The ellipsis sits in the gutter's │ column.
    rows.push(theme.fg("muted", `${Fn.pipe(" ", Str.repeat(lineNumberWidth + 2))}… ${count}`));
  }
  return Arr.join(rows, "\n");
}

// Keep two neighbours on either side. Pi's own "..." gaps aren't retained context and can't be expanded.
function contextFolds(lines: readonly (ParsedDiffLine | null)[]) {
  const folds = new Map<number, number>();
  for (const [start, end] of diffLineRuns(lines, (line) => (line.kind === " " ? "context" : undefined))) {
    const hidden = end - start - 4;
    if (hidden >= 3) folds.set(start + 2, hidden);
  }
  return folds;
}

/**
 * Context and added lines carry new-file numbers and removed lines old ones; the lines a gap hides are unchanged, so `shift` (lines added minus removed so far)
 * moves an old number to the new file.
 */
function newFileLine(line: ParsedDiffLine | null | undefined, shift: number) {
  if (!line?.lineNumber) return undefined;
  const value = Number(Str.trim(line.lineNumber));
  if (!Number.isInteger(value)) return undefined;
  return line.kind === "-" ? value + shift : value;
}

function renderSeparator(safeLine: string, trimmed: string, theme: Theme) {
  if (Fn.pipe(trimmed, Str.startsWith("@@"))) return theme.fg("accent", theme.bold(safeLine));
  if (/^(?:---|\+\+\+|diff |index )/u.test(trimmed)) return theme.fg("muted", safeLine);
  return theme.fg("toolDiffContext", safeLine);
}

function renderDiffParsedLine(
  parsed: ParsedDiffLine,
  highlighted: string | undefined,
  theme: Theme,
  lineNumberWidth: number,
  emphasis: TextRange[] | undefined,
): string {
  const content = highlighted ?? theme.fg("toolOutput", escapeControlChars(expandPreviewTabs(parsed.content)));
  const rendered = emphasis
    ? injectVisibleRanges(content, emphasis, {
        open: wordEmphasisBackground(parsed.kind === "+"),
        close: "\x1b[49m",
        reopenAfterSgr: (sequence) => sequence === "\x1b[0m" || sequence === "\x1b[49m",
      })
    : content;
  const lineNumber = formatDiffLineNumber(parsed.lineNumber, lineNumberWidth);
  if (parsed.kind === "+") return `${DIFF_ADD_MARKER}${theme.fg("toolDiffAdded", `+${lineNumber} │ `)}${rendered}`;
  if (parsed.kind === "-") return `${DIFF_REMOVE_MARKER}${theme.fg("toolDiffRemoved", `-${lineNumber} │ `)}${rendered}`;
  return dimAnsi(`${theme.fg("toolDiffContext", ` ${lineNumber} │ `)}${rendered || theme.fg("toolDiffContext", "")}`);
}

function wordEmphasisBackground(added: boolean): string {
  if (isLightShikiTheme(codePreviewSettings.shikiTheme)) return added ? "\x1b[48;2;194;209;194m" : "\x1b[48;2;216;182;182m";
  return added ? "\x1b[48;2;48;108;68m" : "\x1b[48;2;122;52;62m";
}

function dimAnsi(text: string): string {
  return `\x1b[2m${text}\x1b[22m`;
}

function highlightDiffLineRuns(lines: Array<ParsedDiffLine | null>, lang: string, invalidate?: () => void): Array<string | undefined> {
  const highlighted: Array<string | undefined> = [];
  for (const [start, end] of diffLineRuns(lines, (line) => line.kind)) {
    const source = Arr.join(
      Arr.map(lines.slice(start, end), (line) => expandPreviewTabs(line?.content ?? "")),
      "\n",
    );
    const rendered = renderWithShiki(source, lang, invalidate);
    if (rendered) {
      for (let index = start; index < end; index++) highlighted[index] = rendered[index - start];
    }
  }
  return highlighted;
}
