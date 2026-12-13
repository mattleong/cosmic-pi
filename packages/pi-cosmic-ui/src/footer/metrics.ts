import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import * as Filter from "effect/Filter";
import * as Arr from "effect/Array";
import type { CosmicFooterTextContribution, CosmicFooterTheme } from "../protocol/protocol.ts";
import { alignSides, contributionText, ranked, contributionLine, tone } from "./contributions.ts";
import { INLINE_SEPARATOR } from "../manager/chrome.ts";
import { findOrUndefined } from "pi-cosmic-core/array";

const CACHE_IDS: readonly string[] = ["metrics.cacheRead", "metrics.cacheWrite"];

export function renderMetricsLines(
  contributions: readonly CosmicFooterTextContribution[],
  width: number,
  theme: CosmicFooterTheme,
  compact: boolean,
): string[] {
  if (width <= 0) return [];
  const visible = Arr.filter(ranked(contributions), (entry) => Boolean(contributionText(entry, compact)));
  const [right, regular] = Arr.partition(
    visible,
    Filter.fromPredicate((entry) => entry.align === "right" || entry.id === "metrics.cost"),
  );
  const rightRendered = contributionLine(right, compact, theme);
  const rightRows = rightRendered ? wrapTextWithAnsi(rightRendered, Math.max(1, width)) : [];
  const firstRight = rightRows.shift();
  let available = firstRight ? Math.max(0, width - visibleWidth(firstRight) - 2) : width;
  const rows: string[] = [];
  let current = "";
  let previous: string | undefined;
  let cacheAdded = false;
  for (const entry of regular) {
    let text: string;
    if (CACHE_IDS.includes(entry.id)) {
      if (cacheAdded) continue;
      cacheAdded = true;
      const values = Arr.flatMap(CACHE_IDS, (id) => {
        const cache = findOrUndefined(regular, (candidate) => candidate.id === id);
        return cache ? [tone(theme, cache, contributionText(cache, compact))] : [];
      });
      text = theme.fg("dim", "cache") + " " + Arr.join(values, " ");
    } else text = tone(theme, entry, contributionText(entry, compact));
    const pair = previous === "metrics.input" && entry.id === "metrics.output";
    const separator = current ? (pair ? " " : theme.fg("dim", INLINE_SEPARATOR)) : "";
    const candidate = current + separator + text;
    // A changing cache counter should not push the editor up a row in compact panes.
    if (compact && CACHE_IDS.includes(entry.id) && current && visibleWidth(candidate) > available) continue;
    previous = entry.id;
    if (visibleWidth(candidate) <= available) current = candidate;
    else {
      if (current || available < width) rows.push(current);
      available = width;
      const wrapped = wrapTextWithAnsi(text, width);
      rows.push(...wrapped.slice(0, -1));
      current = wrapped.at(-1) ?? "";
    }
  }
  if (current) rows.push(current);
  if (firstRight) rows[0] = alignSides(rows[0] ?? "", firstRight, width);
  rows.push(...rightRows);
  return rows;
}
