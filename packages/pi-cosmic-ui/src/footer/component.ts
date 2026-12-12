import type { ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Filter from "effect/Filter";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import type { ResolvedCosmicUiConfig } from "../config/schema.ts";
import type { CosmicFooterTextContribution, CosmicFooterTheme } from "../protocol/protocol.ts";
import { applyTextDecorations, builtinContributions, orderedContributions, type FooterRepositoryProjection } from "./builtin-contributions.ts";
import { renderContributionLine } from "./contributions.ts";
import { renderModelContextLine } from "./layout.ts";
import { renderMetricsLines } from "./metrics.ts";
import { renderProviderUsageLines } from "./provider-usage.ts";
import * as Host from "../boundary/host-footer-projection.ts";
import type { FooterRegistry } from "./registry.ts";
import { clipToWidth } from "../manager/chrome.ts";

export const COMPACT_BELOW_COLUMNS = 72;

const isRepositoryIdentity = (entry: CosmicFooterTextContribution) =>
  entry.id === "location" || entry.id === "branch" || entry.id === "pullRequest" || Fn.pipe(entry.id, Str.startsWith("git"));

export function footerLines(
  text: readonly CosmicFooterTextContribution[],
  width: number,
  theme: CosmicFooterTheme,
  compact: boolean,
  currentContextUsage: Host.FooterContextUsage,
  pullRequestUrl: string | undefined,
): string[] {
  const { identity = [], metrics = [], details = [] } = Arr.groupBy(text, (entry) => entry.region);
  const [repository, model] = Arr.partition(identity, Filter.fromPredicate(isRepositoryIdentity));
  const [context, values] = Arr.partition(
    metrics,
    Filter.fromPredicate((entry) => entry.id === "context"),
  );
  const lines: string[] = [];
  const line = (entries: CosmicFooterTextContribution[], url?: string) => renderContributionLine(entries, width, theme, compact, url);
  if (context.length) lines.push(renderModelContextLine(model, currentContextUsage, width, theme, compact));
  else if (model.length) lines.push(line(model));
  if (repository.length) lines.push(line(repository, pullRequestUrl));
  if (values.length) lines.push(...renderMetricsLines(values, width, theme, compact));

  // Usage gets one group per provider, then extension statuses, then any remaining details.
  const extensions: CosmicFooterTextContribution[] = [];
  const other: CosmicFooterTextContribution[] = [];
  for (const entry of details) {
    if (entry.label !== undefined) {
      const body = compact ? (entry.compactText ?? entry.text) : entry.text;
      lines.push(...renderProviderUsageLines(entry.label, body, width, theme, compact));
    } else if (Fn.pipe(entry.id, Str.startsWith("extension."))) extensions.push(entry);
    else other.push(entry);
  }
  for (const entry of extensions) lines.push(line([entry]));
  if (!compact) for (const entry of other) lines.push(line([entry]));
  else if (other.length && width >= 64) lines.push(line(other));
  // Wrapped metric and usage rows can exceed narrow widths by a wide grapheme.
  return Arr.map(lines, (textLine) => clipToWidth(textLine, width, ""));
}

export function createFooterComponent(options: {
  pi: ExtensionAPI;
  ctx: () => ExtensionContext;
  footerData: ReadonlyFooterDataProvider;
  theme: CosmicFooterTheme;
  registry: Pick<FooterRegistry, "snapshot">;
  config(): ResolvedCosmicUiConfig;
  projection(): FooterRepositoryProjection;
}) {
  const { pi, footerData, theme, registry } = options;
  let cached: { readonly leafId: string | null | undefined; readonly model: Host.FooterModel | undefined; readonly usage: Host.FooterContextUsage } | undefined;

  function invalidateContextUsage(): void {
    cached = undefined;
  }

  function contextUsage(ctx: ExtensionContext | undefined, model: Host.FooterModel | undefined): Host.FooterContextUsage {
    if (!ctx) return undefined;
    const leafId = invokeHostCallback<string | null | undefined>(() => ctx.sessionManager.getLeafId(), undefined);
    if (!cached || cached.leafId !== leafId || cached.model !== model) cached = { leafId, model, usage: Host.materializeContextUsage(ctx) };
    return cached.usage;
  }

  /** Everything a footer render reads except the theme, whose changes reach `invalidate()`. */
  const readInputs = (width: number) => {
    const config = options.config();
    const ctx = invokeHostCallback<ExtensionContext | undefined>(options.ctx, undefined);
    const model = ctx ? Host.materializeModel(ctx) : undefined;
    const usage = contextUsage(ctx, model?.source);
    const host = Host.materializeFooterHostProjection({ pi, ctx, footerData, model });
    const { contributions } = registry.snapshot();
    return { width, config, contributions, usage, host, projection: options.projection(), hyperlinks: getCapabilities().hyperlinks };
  };
  type Inputs = ReturnType<typeof readInputs>;
  // Pi renders the footer on every frame, mostly with unchanged inputs.
  let rendered: { readonly inputs: Inputs; readonly lines: readonly string[] } | undefined;
  const cacheMatches = (right: Inputs) => {
    const left = rendered?.inputs;
    return (
      left &&
      left.width === right.width &&
      left.config === right.config &&
      left.projection === right.projection &&
      left.contributions === right.contributions &&
      left.hyperlinks === right.hyperlinks &&
      Host.sameContextUsage(left.usage, right.usage) &&
      Host.sameFooterHostProjection(left.host, right.host)
    );
  };

  return {
    invalidate(): void {
      cached = undefined;
      rendered = undefined;
    },
    invalidateContextUsage,
    render(width: number): string[] {
      if (width <= 0) return [];
      return invokeHostCallback(() => {
        const inputs = readInputs(width);
        if (rendered && cacheMatches(inputs)) return [...rendered.lines];
        const { config, projection, contributions, usage, host } = inputs;
        const [statuses, external] = Arr.partition(
          contributions,
          Filter.fromPredicate((entry) => entry.kind === "status"),
        );
        const placements = new Map(Arr.map(statuses, (entry) => [entry.id, entry] as const));
        const entries = [...builtinContributions(host, projection, placements), ...external];
        const text = applyTextDecorations(orderedContributions(entries, config));
        const compact = config.footer.density === "compact" || (config.footer.density === "auto" && width < COMPACT_BELOW_COLUMNS);
        const lines = footerLines(text, width, theme, compact, usage, projection.pullRequestUrl);
        rendered = { inputs, lines };
        return [...lines];
      }, []);
    },
  };
}
