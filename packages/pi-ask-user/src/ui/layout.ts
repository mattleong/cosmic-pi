import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { padListDetailRow } from "pi-cosmic-ui/manager/list-detail";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { stripTerminalControls } from "pi-cosmic-core/security";

// Titles only label tabs, review rows, and headings; the schema admits longer ones than fit there.
// Plain text, since a heading subject escapes the styling a clipped label would carry.
const label = (text: string, width: number) => stripTerminalControls(clipToWidth(stripTerminalControls(text), width));
export const titleLabel = (title: string) => label(title, 24);
export const questionTitles = (questions: ReadonlyArray<{ readonly title: string }>) =>
  Arr.join(
    Arr.map(questions, (question) => titleLabel(question.title)),
    ", ",
  );

// An asker is an agent's display name; one line names it, however long the name it was given.
export const askerLabel = (asker: string) => label(asker, 48);

/**
 * Wraps `value` after `prefix`. Continuation lines hang `hang` columns further in, under the text that follows a list number or label; every line wraps at the
 * narrower width so they align.
 */
export function appendWrapped(lines: string[], prefix: string, value: string, width: number, hang = 0): void {
  const safeWidth = Math.max(1, width);
  const safePrefix = clipToWidth(prefix, safeWidth, "");
  const prefixWidth = visibleWidth(safePrefix);
  const indent = Math.max(0, Math.min(hang, safeWidth - prefixWidth - 8));
  const available = Math.max(1, safeWidth - prefixWidth - indent);
  const wrapped = wrapTextWithAnsi(value, available);
  const continuation = Fn.pipe(" ", Str.repeat(prefixWidth + indent));
  for (const [index, line] of wrapped.entries()) {
    lines.push(clipToWidth(`${index === 0 ? safePrefix : continuation}${line}`, safeWidth, ""));
  }
}

/** Tab labels stay whole; clip only a single label wider than its row. */
export function packTabs(parts: readonly string[], width: number): string[] {
  const lines: string[] = [];
  const limit = Math.max(1, width);
  let row = "";
  for (const part of parts) {
    const candidate = `${row} ${part}`;
    if (row && visibleWidth(candidate) > limit) {
      lines.push(clipToWidth(row, limit));
      row = ` ${part}`;
    } else row = candidate;
  }
  if (row) lines.push(clipToWidth(row, limit));
  return lines;
}

export const borderLine = (width: number, theme: Theme): string => theme.fg("accent", Fn.pipe("─", Str.repeat(Math.max(1, width))));

// Right rows must already be exactly `rightWidth` columns wide, as PreviewPane frames them;
// only rows past the end of the right column are filled.
export function joinColumns(left: ReadonlyArray<string>, right: ReadonlyArray<string>, leftWidth: number, rightWidth: number): string[] {
  const blank = Fn.pipe(" ", Str.repeat(Math.max(0, rightWidth)));
  return Arr.map(left.length >= right.length ? left : right, (_, index) => `${padListDetailRow(left[index] ?? "", leftWidth)}  ${right[index] ?? blank}`);
}
