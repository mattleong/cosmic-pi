import { visibleWidth } from "@earendil-works/pi-tui";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { clampPercent, formatTokens } from "pi-cosmic-core/display";
import type { CosmicFooterTextContribution, CosmicFooterTheme } from "../protocol/protocol.ts";
import { alignSides, ranked, contributionLine, renderContributionLine } from "./contributions.ts";
import { contextConsumptionTone, progressBar } from "./meter.ts";
import { findOrUndefined } from "pi-cosmic-core/array";

function contextUsageCandidates(
  usage: { contextWindow?: number; tokens?: number | null; percent?: number | null } | undefined,
  theme: CosmicFooterTheme,
  compact: boolean,
): string[] {
  const contextWindow = usage?.contextWindow ?? 0;
  const percent = usage?.percent;
  const label = theme.fg("accent", "▤");
  if (percent === null || percent === undefined) {
    const unknown = theme.fg("muted", contextWindow > 0 ? `?/${formatTokens(contextWindow)}` : "?");
    return [`${label} ${unknown}`, `${label} ?`];
  }

  const remaining = clampPercent(100 - percent);
  const color = contextConsumptionTone(percent);
  const meter = progressBar(remaining, compact ? 6 : 10, theme, color);
  // Keep the meter and percentage anchored as the remaining counts lose digits.
  const percentage = theme.fg(color, Fn.pipe(`${Math.round(remaining)}% left`, Str.padStart(9)));
  const summary = `${label} ${meter} ${percentage}`;
  const candidates = [summary, `${label} ${percentage}`];
  if (contextWindow > 0) {
    const tokens = usage?.tokens ?? Math.round((percent / 100) * contextWindow);
    const left = Fn.pipe(formatTokens(Math.max(0, contextWindow - tokens)), Str.padStart(5));
    const counts = theme.fg("syntaxNumber", `${left}/${formatTokens(contextWindow)}`);
    candidates.unshift(`${label} ${counts} ${meter} ${percentage}`);
  }
  return candidates;
}

export function renderModelContextLine(
  modelIdentity: CosmicFooterTextContribution[],
  usage: { contextWindow?: number; tokens?: number | null; percent?: number | null } | undefined,
  width: number,
  theme: CosmicFooterTheme,
  compact: boolean,
): string {
  if (width <= 0) return "";
  const leftRaw = contributionLine(ranked(modelIdentity), compact);
  const leftWidth = visibleWidth(leftRaw);
  const contextBudget = leftRaw ? Math.max(1, width - leftWidth - 2) : width;
  const candidates = contextUsageCandidates(usage, theme, compact);
  const shortest = candidates.at(-1) ?? "";
  const context = findOrUndefined(candidates, (candidate) => visibleWidth(candidate) <= contextBudget) ?? (visibleWidth(shortest) <= width ? shortest : "");
  const contextWidth = visibleWidth(context);
  const leftBudget = Math.max(0, width - contextWidth - (leftRaw ? 2 : 0));
  const left = modelIdentity.length ? renderContributionLine(modelIdentity, leftBudget, theme, compact) : "";
  return alignSides(left, context, width);
}
