import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import type { ResolvedCosmicUiConfig } from "../config/schema.ts";
import { abbreviateHomePath } from "pi-cosmic-core/platform/paths";
import { formatTokens, formatCost } from "pi-cosmic-core/display";
import type {
  CosmicFooterColor,
  CosmicFooterStatusContribution,
  CosmicFooterTextContribution,
} from "../protocol/protocol.ts";
import { DEFAULT_CONTRIBUTION_ORDER, type FooterRenderEntry } from "./contributions.ts";
import { gitCounters, type FooterGitStatus } from "./git.ts";
import type { FooterHostProjection } from "../boundary/host-footer-projection.ts";
import type { FooterTotals } from "../boundary/host-usage.ts";

/**
 * A short working directory that stays rooted: `~/web` directly under home, otherwise its root and
 * last component around `…` (`~/…/cosmic-pi`, `/…/web`), never a bare basename.
 */
export function compactLocation(location: string): string {
  const normalized = location.length > 1 ? Fn.pipe(location, Str.replace(/\/+$/u, "")) : location;
  const parts = Str.split(normalized, "/");
  // `/srv` and `~/web` already show only their root and last component.
  if (parts.length <= 2) return normalized;
  return `${parts[0] ?? ""}/…/${parts.at(-1) ?? ""}`;
}

const THINKING_COLORS: ReadonlyMap<string, CosmicFooterColor> = new Map([
  ["off", "thinkingOff"],
  ["minimal", "thinkingMinimal"],
  ["low", "thinkingLow"],
  ["medium", "thinkingMedium"],
  ["high", "thinkingHigh"],
  ["xhigh", "thinkingXhigh"],
  ["max", "thinkingMax"],
]);

export type FooterStatusPlacements = ReadonlyMap<string, CosmicFooterStatusContribution>;

export interface FooterRepositoryProjection {
  readonly totals: FooterTotals;
  readonly gitStatus: FooterGitStatus | undefined;
  readonly pullRequestNumber: number | undefined;
  readonly pullRequestUrl: string | undefined;
  readonly homeDirectory: string | undefined;
}

const textEntry = (
  id: string,
  text: string,
  region: FooterRenderEntry["region"],
  priority: number,
  order: number,
  style?: Omit<FooterRenderEntry, "kind" | "id" | "text" | "region" | "priority" | "order">,
): FooterRenderEntry => ({ kind: "text", id, region, text, priority, order, ...style });

// Input/output arrows follow Pi's footer. Compact density keeps only cache reads.
const TOKEN_METRICS = [
  ["input", "↑", 200],
  ["output", "↓", 210],
  ["cacheRead", "r", 220],
  ["cacheWrite", "w", 230],
] as const;

const gitContributions = (status: FooterGitStatus): FooterRenderEntry[] => {
  const entries: FooterRenderEntry[] = [];
  const counters = gitCounters(status);
  if (counters.length) {
    const text = Arr.join(
      Arr.map(counters, (counter) => counter.text),
      " ",
    );
    entries.push(
      textEntry("git", text, "identity", 80, 300, { gitCounters: counters, align: "right" }),
    );
  }
  // Count summaries use the Unicode minus; ASCII `-` stays a diff line prefix.
  const lines = Arr.join(
    Arr.filter(
      [
        status.linesAdded ? `+${status.linesAdded}` : undefined,
        status.linesRemoved ? `−${status.linesRemoved}` : undefined,
      ],
      Predicate.isString,
    ),
    " ",
  );
  if (lines)
    entries.push(
      textEntry("git.lines", `${lines} lines`, "identity", 75, 310, {
        compactText: lines,
        align: "right",
      }),
    );
  return entries;
};

export function builtinContributions(
  host: FooterHostProjection,
  { totals, gitStatus, pullRequestNumber, homeDirectory }: FooterRepositoryProjection,
  statusPlacements: FooterStatusPlacements,
): CosmicFooterTextContribution[] {
  const { model, thinking, sessionName, branch, subscription } = host;
  const location = abbreviateHomePath(host.cwd, homeDirectory);
  const compactText = model?.id ?? "no-model";
  const modelText =
    host.providerCount > 1 && model ? `${model.provider} / ${model.id}` : compactText;
  const entries = [
    textEntry("model", modelText, "identity", 100, 0, { compactText, tone: "normal" }),
  ];
  if (model?.reasoning)
    entries.push(
      textEntry("effort", thinking === "off" ? "thinking off" : thinking, "identity", 95, 100, {
        tone: "normal",
        color: THINKING_COLORS.get(thinking) ?? "thinkingText",
      }),
    );
  entries.push(
    textEntry("location", `⌂ ${location}`, "identity", 100, 200, {
      compactText: `⌂ ${compactLocation(location)}`,
      tone: "normal",
      color: "accent",
    }),
    textEntry("context", "", "metrics", 100, 0),
  );
  if (branch) {
    const text = `⎇ ${branch}`;
    entries.push(
      textEntry("branch", text, "identity", 90, 200, {
        compactText: text,
        tone: "normal",
        color: "syntaxType",
      }),
    );
    if (pullRequestNumber)
      entries.push(textEntry("pullRequest", `PR #${pullRequestNumber}`, "identity", 85, 250));
  }
  if (gitStatus) entries.push(...gitContributions(gitStatus));
  if (sessionName)
    entries.push(textEntry("session", sessionName, "metrics", 80, 100, { tone: "accent" }));
  for (const [key, prefix, order] of TOKEN_METRICS) {
    if (!totals[key]) continue;
    const text = `${prefix}${formatTokens(totals[key])}`;
    entries.push(
      textEntry(`metrics.${key}`, text, "metrics", 90, order, {
        compactText: key === "cacheWrite" ? "" : text,
      }),
    );
  }
  if (totals.cost || subscription) {
    const text = `${formatCost(totals.cost)}${subscription ? " (sub)" : ""}`;
    entries.push(textEntry("metrics.cost", text, "metrics", 90, 240, { align: "right" }));
  }
  for (const { id, text } of host.extensionStatuses) {
    const placement = statusPlacements.get(id);
    entries.push(
      textEntry(
        `extension.${id}`,
        text,
        placement?.region ?? "details",
        placement?.priority ?? 20,
        placement?.order ?? 1020,
        placement?.align ? { align: placement.align } : undefined,
      ),
    );
  }
  return entries;
}

export function applyTextDecorations(
  entries: readonly CosmicFooterTextContribution[],
): CosmicFooterTextContribution[] {
  const prefixes = new Map<string, string>();
  const consumed = new Set<CosmicFooterTextContribution>();
  for (const entry of entries) {
    const target = entry.decorates;
    if (target === undefined) continue;
    if (!Arr.some(entries, (candidate) => candidate !== entry && candidate.id === target)) continue;
    consumed.add(entry);
    prefixes.set(target, (prefixes.get(target) ?? "") + entry.text);
  }
  if (prefixes.size === 0) return [...entries];
  return Arr.flatMap(entries, (entry) => {
    if (consumed.has(entry)) return [];
    const prefix = prefixes.get(entry.id);
    if (prefix === undefined) return [entry];
    return [
      Object.assign(
        {},
        entry,
        { text: `${prefix}${entry.text}` },
        entry.compactText === undefined ? {} : { compactText: `${prefix}${entry.compactText}` },
      ),
    ];
  });
}

export function orderedContributions(
  values: CosmicFooterTextContribution[],
  config: ResolvedCosmicUiConfig,
): CosmicFooterTextContribution[] {
  const order = new Map(Arr.map(config.footer.order, (id, index) => [id, index] as const));
  const hidden = config.footer.hidden;
  return Arr.sort(
    Arr.flatMap(values, (value) => {
      if (
        hidden.includes(value.id) ||
        (Fn.pipe(value.id, Str.startsWith("metrics.")) && hidden.includes("metrics")) ||
        (Fn.pipe(value.id, Str.startsWith("git.")) && hidden.includes("git")) ||
        (Fn.pipe(value.id, Str.startsWith("extension.")) && hidden.includes("extensions"))
      ) {
        return [];
      }
      const configuredOrder = order.get(value.id);
      return [
        configuredOrder === undefined
          ? value
          : Object.assign({}, value, { order: configuredOrder }),
      ];
    }),
    Order.mapInput(
      Order.Number,
      (entry: CosmicFooterTextContribution) => entry.order ?? DEFAULT_CONTRIBUTION_ORDER,
    ),
  );
}
