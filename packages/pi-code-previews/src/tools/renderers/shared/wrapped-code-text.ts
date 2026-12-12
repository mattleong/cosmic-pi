import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { cachedComponent, renderExpansionAffordance } from "pi-cosmic-ui/tool";
import { hiddenRowsStandIn } from "../../../preview/format";
import { wrapAnsiToWidth } from "../../../shared/terminal-text";

/** One logical preview line and the prefix its wrapped continuation rows start with. */
interface CodeLine {
  readonly text: string;
  readonly continuation: string;
}

export type WrappedCodeRow = CodeLine | { readonly hidden: number };

/** Code continues past its own indentation by this much, so a wrapped tail never reads as a new line. */
const HANGING_INDENT = 2;

/** The continuation for an unnumbered code line: its own indentation plus a hanging indent. */
export function hangingContinuation(line: string): string {
  const indentation = line.length - Str.trimStart(line).length;
  return Fn.pipe(" ", Str.repeat(indentation + HANGING_INDENT));
}

/**
 * Wraps code at the width it is drawn at, so a long line continues under its own code column
 * instead of running back through the line-number gutter or the indentation.
 */
export const wrappedCodeText = (
  rows: readonly WrappedCodeRow[],
  total: number,
  limit: number,
  theme: Theme,
): Component =>
  cachedComponent((width) => {
    const lines: string[] = [];
    let remaining = limit || Number.POSITIVE_INFINITY;
    let clipped = false;
    const onTruncate = () => {
      clipped = true;
    };
    const wrap = ({ text, continuation }: CodeLine) =>
      wrapAnsiToWidth(
        text,
        width,
        remaining,
        // A prefix wider than half the row would leave almost no room for the code it carries.
        visibleWidth(continuation) * 2 <= width ? continuation : "",
        { breakAtWords: true, onTruncate },
      );

    for (const [index, row] of rows.entries()) {
      if (remaining === 0 || "hidden" in row) {
        // Keep only complete lines at the end, folding any that no longer fit into the same gap.
        const tail: string[][] = [];
        for (let i = rows.length - 1; remaining > 0 && i > index; i--) {
          const last = rows[i];
          if (!last || "hidden" in last) break;
          const wrapped = wrap(last);
          if (clipped) break;
          tail.push(wrapped);
          remaining -= wrapped.length;
        }
        const hidden = total - index - tail.length;
        lines.push(clipToWidth(hiddenRowsStandIn(theme, hidden, "line"), width));
        for (let i = tail.length - 1; i >= 0; i--)
          for (const line of tail[i] ?? []) lines.push(line);
        break;
      }
      const wrapped = wrap(row);
      for (const line of wrapped) lines.push(line);
      if (clipped) {
        // A partial line can't be described by the count of whole lines omitted.
        lines.push(clipToWidth(renderExpansionAffordance("more content", false, theme), width));
        break;
      }
      remaining -= wrapped.length;
    }
    return lines;
  });
