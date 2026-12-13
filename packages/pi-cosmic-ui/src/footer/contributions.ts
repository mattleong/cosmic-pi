import { visibleWidth } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Filter from "effect/Filter";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { findOrUndefined } from "pi-cosmic-core/array";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import type { CosmicFooterColor, CosmicFooterTextContribution as Entry, CosmicFooterTheme } from "../protocol/protocol.ts";
import { clipToWidth, INLINE_SEPARATOR } from "../manager/chrome.ts";
import type { GitCounter } from "./git.ts";
import { webHyperlink } from "./hyperlink.ts";

export function alignSides(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (!right) return clipToWidth(left, width, "");
  const rightWidth = Math.min(visibleWidth(right), width);
  const clippedRight = clipToWidth(right, rightWidth, "");
  if (!left) return `${Fn.pipe(" ", Str.repeat(Math.max(0, width - visibleWidth(clippedRight))))}${clippedRight}`;

  const leftWidth = Math.max(0, width - visibleWidth(clippedRight) - 2);
  const clippedLeft = clipToWidth(left, leftWidth, "…");
  const padding = Fn.pipe(" ", Str.repeat(Math.max(1, width - visibleWidth(clippedLeft) - visibleWidth(clippedRight))));
  return clipToWidth(`${clippedLeft}${padding}${clippedRight}`, width, "");
}

const CONTRIBUTION_COLORS: ReadonlyMap<string, CosmicFooterColor> = new Map([
  ["model", "accent"],
  ["pullRequest", "mdLink"],
  ["git", "syntaxOperator"],
  ["session", "customMessageLabel"],
  ["metrics.input", "syntaxVariable"],
  ["metrics.output", "thinkingHigh"],
  ["metrics.cacheRead", "dim"],
  ["metrics.cacheWrite", "dim"],
  ["metrics.cost", "syntaxNumber"],
]);

function contributionColor(entry: Entry): CosmicFooterColor {
  const { id, tone: style, color } = entry;
  if (style === "warning" || style === "error") return style;
  return color ?? CONTRIBUTION_COLORS.get(id) ?? (style === "normal" ? "text" : (style ?? "accent"));
}

/** Built-in counter metadata stays local to rendering, outside the producer protocol. */
export type FooterRenderEntry = Entry & { readonly gitCounters?: readonly GitCounter[] };

export const gitCounterText = (counters: readonly GitCounter[], theme?: CosmicFooterTheme) => {
  const values = Arr.map(counters, ({ color, text }) => (theme ? theme.fg(color, text) : text));
  return Arr.join(values, " ");
};

export function tone(theme: CosmicFooterTheme, contribution: FooterRenderEntry, text: string): string {
  if (contribution.gitCounters) {
    const counters = contribution.gitCounters;
    const raw = gitCounterText(counters);
    // Decorations can prefix the fitted text. Color only the built-in counters, not the prefix.
    if (Fn.pipe(text, Str.endsWith(raw))) {
      const prefix = Fn.pipe(text, Str.slice(0, text.length - raw.length));
      return (prefix ? theme.fg(contributionColor(contribution), prefix) : "") + gitCounterText(counters, theme);
    }
  }
  const speedMark = contribution.id === "effort" ? /^⚡+/u.exec(text)?.[0] : undefined;
  if (speedMark) {
    const effort = Fn.pipe(text, Str.slice(speedMark.length));
    return `${theme.fg("warning", speedMark)}${effort ? theme.fg(contributionColor(contribution), effort) : ""}`;
  }
  if (contribution.id === "git.lines") {
    return Arr.join(
      Arr.map(Arr.filter(Str.split(text, " "), Str.isNonEmpty), (value) => {
        const color = Fn.pipe(value, Str.startsWith("+"))
          ? "toolDiffAdded"
          : Fn.pipe(value, Str.startsWith("−"))
            ? "toolDiffRemoved"
            : Fn.pipe(value, Str.startsWith("~"))
              ? "syntaxNumber"
              : "dim";
        return theme.fg(color, value);
      }),
      theme.fg("dim", " "),
    );
  }
  return theme.fg(contributionColor(contribution), text);
}

export const DEFAULT_CONTRIBUTION_ORDER = 500;
export const contributionOrder = Order.mapInput(Order.Number, (entry: Entry) => entry.order ?? DEFAULT_CONTRIBUTION_ORDER);
const priority = (entry: Entry) => entry.priority ?? 50;
const rank = Order.combine(contributionOrder, Order.mapInput(Order.flip(Order.Number), priority));
export const ranked = (entries: readonly Entry[]) => Arr.sort(entries, rank);

export const contributionText = (entry: Entry, compact: boolean) => sanitizeTerminalLine(compact ? (entry.compactText ?? entry.text) : entry.text);

export function contributionLine(entries: readonly Entry[], compact: boolean, theme?: CosmicFooterTheme, url?: string) {
  const parts = Arr.flatMap(entries, (entry) => {
    const text = contributionText(entry, compact);
    if (!text) return [];
    if (!theme) return [text];
    const styled = tone(theme, entry, text);
    return [entry.id === "pullRequest" ? webHyperlink(styled, url) : styled];
  });
  return Arr.join(parts, theme ? theme.fg("dim", INLINE_SEPARATOR) : INLINE_SEPARATOR);
}

function fitSide(entries: Entry[], room: number, compact: boolean, marker: string) {
  const fitted = [...entries];
  let raw = contributionLine(fitted, compact);
  while (fitted.length > 1 && visibleWidth(raw) > room) {
    const lowest = Arr.reduce(fitted, 0, (index, entry, i) => (priority(entry) < (fitted[index]?.priority ?? 50) ? i : index));
    fitted.splice(lowest, 1);
    raw = contributionLine(fitted, compact);
  }
  const clipped = clipToWidth(raw, room, marker);
  return { fitted, compact, raw, clipped, width: visibleWidth(clipped), losesText: fitted.length < entries.length || clipped !== raw };
}

export function renderContributionLine(contributions: Entry[], width: number, theme: CosmicFooterTheme, compact: boolean, pullRequestUrl?: string): string {
  if (width <= 0) return "";
  const [right, left] = Arr.partition(
    ranked(contributions),
    Filter.fromPredicate((entry) => entry.align === "right"),
  );
  const identity = findOrUndefined(left, (entry) => entry.id === "branch" || entry.id === "model");
  const fit = (dense: boolean) => {
    // Give the branch or model first claim on space, but keep room for status on long names.
    const reserved = identity ? Math.min(Math.ceil(width / 2), visibleWidth(contributionText(identity, dense)) + 2) : 0;
    const end = fitSide(right, width - reserved, dense, "…");
    const gap = left.length && end.width ? 2 : 0;
    const start = fitSide(left, Math.max(0, width - end.width - gap), dense, "…");
    return { start, end };
  };
  // Shorten the directory or provider before dropping a whole identity or clipping the model.
  let { start, end } = fit(compact);
  if (!compact && (start.losesText || end.losesText)) {
    const shorter = fit(true);
    const gain = shorter.start.fitted.length + shorter.end.fitted.length > start.fitted.length + end.fitted.length;
    if (gain || start.clipped !== start.raw || end.clipped !== end.raw) ({ start, end } = shorter);
  }
  // Link only complete, fitted text so clipping cannot leave an open hyperlink.
  const style = (side: ReturnType<typeof fitSide>) =>
    side.clipped === side.raw ? contributionLine(side.fitted, side.compact, theme, pullRequestUrl) : theme.fg("text", side.clipped);
  const first = style(start);
  const last = style(end);
  if (!end.clipped) return clipToWidth(first, width, "");
  if (!start.clipped) return clipToWidth(last, width, "");
  const padding = Fn.pipe(" ", Str.repeat(Math.max(1, width - start.width - end.width)));
  const line = `${first}${padding}${last}`;
  return clipToWidth(line, width, "");
}
