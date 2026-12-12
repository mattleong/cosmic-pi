import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { codeUnitAt, indexOfFrom, lastIndexOfFrom } from "pi-cosmic-core/text-scan";
import { visibleWidth } from "@earendil-works/pi-tui";
import { clipToWidth, wrapWords } from "pi-cosmic-ui/manager";

// Bound once: Pi's loader routes each imported-helper call through an interop proxy.
const codeAt = codeUnitAt;
const indexFrom = indexOfFrom;
const lastIndexFrom = lastIndexOfFrom;

const ESCAPE_CODE = 0x1b;

export function escapeControlChars(text: string): string {
  // @effect-diagnostics-next-line preferEffectString:off -- Str.replace accepts only a string replacement.
  return text.replace(/\p{Cc}/gu, (char) => (char === "\t" || char === "\n" ? char : char === "\x1b" ? "␛" : char === "\r" ? "␍" : "�"));
}

export function escapeLineControlChars(line: string): string {
  return escapeControlChars(Fn.pipe(line, Str.endsWith("\r")) ? Fn.pipe(line, Str.slice(0, -1)) : line);
}

/**
 * A plain line without line breaks, wrapped to `width` between words; a word wider than a row, such as a long path, breaks after `/`, then after `-`, `_`, or
 * `.`, then anywhere. Its indent stays on the first row when the row's first words fit beside it.
 */
export function wrapIndentedLine(line: string, width: number): string[] {
  const rest = Str.trimStart(line);
  const indent = Fn.pipe(line, Str.slice(0, line.length - rest.length));
  const lead = visibleWidth(indent);
  const [first = "", ...more] = wrapWords(rest, Math.max(1, width - lead), width);
  return [visibleWidth(first) + lead <= width ? `${indent}${first}` : first, ...more];
}

const PRINTABLE_ASCII_RE = /^[ -~]*$/;

export function matchSgrSequence(text: string, index: number): string | undefined {
  if (codeAt(text, index) !== ESCAPE_CODE || text[index + 1] !== "[") return undefined;
  for (let end = index + 2; end < text.length; end++) {
    const code = codeAt(text, end);
    if ((code >= 0x30 && code <= 0x39) || code === 0x3b) continue;
    return text[end] === "m" ? Fn.pipe(text, Str.slice(index, end + 1)) : undefined;
  }
  return undefined;
}

export function replaceSgrSequences(text: string, replace: (sequence: string, parameters: string) => string): string {
  let out = "";
  for (let index = 0; index < text.length; ) {
    const sequence = matchSgrSequence(text, index);
    if (sequence) {
      out += replace(sequence, Fn.pipe(sequence, Str.slice(2, -1)));
      index += sequence.length;
    } else {
      out += text[index] ?? "";
      index++;
    }
  }
  return out;
}

function isTruncationSafe(row: string): boolean {
  for (let index = 0; index < row.length; ) {
    const code = codeAt(row, index);
    if ((code >= 0x20 && code <= 0x7e) || code === 0x09) {
      index++;
      continue;
    }
    const sequence = matchSgrSequence(row, index);
    if (!sequence) return false;
    index += sequence.length;
  }
  return true;
}
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function injectVisibleRanges(
  ansi: string,
  ranges: Array<[number, number]>,
  options: { open: string; close: string; reopenAfterSgr?: (sequence: string) => boolean },
): string {
  let visible = 0;
  let out = "";
  let active = false;
  let rangeIndex = 0;
  const sorted = Arr.sortWith(
    Arr.filter(ranges, ([start, end]) => end > start),
    (range: [number, number]) => range[0],
    Order.Number,
  );
  for (let i = 0; i < ansi.length; i++) {
    const sgr = matchSgrSequence(ansi, i);
    if (sgr) {
      out += active && options.reopenAfterSgr?.(sgr) ? `${sgr}${options.open}` : sgr;
      i += sgr.length - 1;
      continue;
    }
    while (visible >= (sorted[rangeIndex]?.[1] ?? Infinity)) {
      if (active) out += options.close;
      active = false;
      rangeIndex++;
    }
    const range = sorted[rangeIndex];
    if (!active && range && visible >= range[0] && visible < range[1]) {
      out += options.open;
      active = true;
    }
    out += ansi[i] ?? "";
    visible++;
  }
  return active ? out + options.close : out;
}

/** How far back from the edge a wrap may move to land on a word boundary instead of mid-word. */
const WORD_BREAK_WINDOW = 12;

const NON_SPACE_RE = /\S/u;

/**
 * Wraps ANSI text to `width`, starting each continuation row with `continuationPrefix`. With `breakAtWords`, a row ends at the last space within a few columns
 * of the edge rather than splitting the word that crosses it. `onTruncate` signals hidden content, not an exact fit.
 */
export function wrapAnsiToWidth(
  text: string,
  width: number,
  maxRows = 3,
  continuationPrefix = "",
  options: { readonly breakAtWords?: boolean; readonly onTruncate?: () => void } = {},
): string[] {
  if (width <= 0) return [""];

  const rows: string[] = [];
  const continuationWidth = visibleWidth(continuationPrefix);
  const breakAtWords = options.breakAtWords === true;
  let row = "";
  let rowWidth = 0;
  let state = "";
  let wordBreak: { index: number; width: number; state: string } | undefined;
  let rowHasWord = false;

  /** Records the last space in `plain`, about to be appended, as a wrap point once a word precedes it. */
  function noteWordBreak(plain: string): void {
    const space = lastIndexFrom(plain, " ", plain.length);
    if (space >= 0 && (rowHasWord || NON_SPACE_RE.test(Fn.pipe(plain, Str.slice(0, space)))))
      wordBreak = { index: row.length + space + 1, width: rowWidth + space + 1, state: state };
    rowHasWord ||= NON_SPACE_RE.test(plain);
  }

  // If a word began near the edge, move it intact to the next row. Its styles
  // resume at the break, not at the end of the text we have already scanned.
  function pushRow(incoming?: number) {
    const point = wordBreak;
    const tailWidth = point ? rowWidth - point.width : 0;
    const move =
      point && incoming !== undefined && rows.length + 1 < maxRows && tailWidth <= WORD_BREAK_WINDOW && continuationWidth + tailWidth + incoming <= width;
    const tail = move ? Fn.pipe(row, Str.slice(point.index)) : "";
    if (move) {
      row = Fn.pipe(row, Str.slice(0, point.index));
      rowWidth = point.width;
    }
    rows.push(truncateWrappedRow(row, rowWidth, width));
    wordBreak = undefined;
    rowHasWord = Boolean(move) && tailWidth > 0;
    if (rows.length >= maxRows) return false;
    row = (move ? point.state : state) + continuationPrefix + tail;
    rowWidth = continuationWidth + (move ? tailWidth : 0);
    return true;
  }

  function append(segment: string, cells: number) {
    if (rowWidth > 0 && rowWidth + cells > width) {
      // A space at the edge is the boundary itself; it would only indent the next row.
      if (breakAtWords && segment === " " && rowHasWord) return pushRow();
      if (!pushRow(cells)) return false;
      if (rowWidth > 0 && rowWidth + cells > width) {
        row = state;
        rowWidth = 0;
      }
    }
    if (cells > width && rowWidth === 0) {
      const clipped = clipToWidth(segment, width, "");
      row += clipped;
      rowWidth += visibleWidth(clipped);
      return pushRow();
    }
    if (breakAtWords) noteWordBreak(segment);
    row += segment;
    rowWidth += cells;
    return true;
  }

  for (let index = 0; index < text.length; ) {
    const ansi = matchSgrSequence(text, index);
    if (ansi) {
      row += ansi;
      state = updateAnsiState(state, ansi);
      index += ansi.length;
      continue;
    }
    const next = indexFrom(text, "\x1b", index + 1);
    const end = next < 0 ? text.length : next;
    const plain = escapeControlChars(Fn.pipe(text, Str.slice(index, end)));
    if (plain.length <= width - rowWidth && PRINTABLE_ASCII_RE.test(plain)) append(plain, plain.length);
    else
      for (const { segment } of segmenter.segment(plain)) {
        if (!append(segment, visibleWidth(segment))) {
          truncateLastRow(rows, width);
          options.onTruncate?.();
          return rows;
        }
      }
    index = end;
  }
  rows.push(truncateWrappedRow(row, rowWidth, width));
  return rows.length > maxRows ? truncateLastRow(rows.slice(0, maxRows), width) : rows;
}

function truncateWrappedRow(row: string, rowWidth: number, width: number): string {
  if (rowWidth <= width && isTruncationSafe(row)) return row;
  return clipToWidth(row, width, "");
}

function truncateLastRow(rows: string[], width: number): string[] {
  const last = rows.at(-1);
  if (last !== undefined) rows[rows.length - 1] = clipToWidth(last + "…", width);
  return rows;
}

const ANSI_STATE_GROUPS: Array<{ isSet: (parameters: string) => boolean; reset: string }> = [
  { isSet: (parameters) => Fn.pipe(parameters, Str.startsWith("38;")) && parameters.length > 3, reset: "39" },
  { isSet: (parameters) => Fn.pipe(parameters, Str.startsWith("48;")) && parameters.length > 3, reset: "49" },
  { isSet: (parameters) => parameters === "1", reset: "22" },
  { isSet: (parameters) => parameters === "2", reset: "22" },
  { isSet: (parameters) => parameters === "3", reset: "23" },
  { isSet: (parameters) => parameters === "4", reset: "24" },
];

function updateAnsiState(current: string, sequence: string): string {
  const parameters = Fn.pipe(sequence, Str.slice(2, -1));
  if (parameters === "0") return "";
  const groups = Arr.filter(ANSI_STATE_GROUPS, (group) => group.isSet(parameters) || group.reset === parameters);
  if (groups.length === 0) return current + sequence;
  const kept = replaceSgrSequences(current, (existing, existingParameters) => (Arr.some(groups, (group) => group.isSet(existingParameters)) ? "" : existing));
  return Arr.some(groups, (group) => group.reset === parameters) ? kept : kept + sequence;
}
