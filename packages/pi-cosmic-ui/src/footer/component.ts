import type { ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Filter from "effect/Filter";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import type { ResolvedCosmicUiConfig } from "../config/schema.ts";
import type { CosmicFooterContribution, CosmicFooterTextContribution, CosmicFooterTheme } from "../protocol/protocol.ts";
import { applyTextDecorations, builtinContributions, orderedContributions, type FooterRepositoryProjection } from "./builtin-contributions.ts";
import { renderContributionLine } from "./contributions.ts";
import { renderModelContextLine } from "./layout.ts";
import { renderMetricsLines } from "./metrics.ts";
import { renderProviderUsageLines } from "./provider-usage.ts";
import * as Host from "../boundary/host-footer-projection.ts";
import type { FooterRegistry } from "./registry.ts";
import { clipToWidth } from "../manager/chrome.ts";

/** Everything a footer render reads except the theme, whose changes reach `invalidate()`. */
interface FooterRenderInputs {
  readonly width: number;
  readonly config: ResolvedCosmicUiConfig;
  readonly projection: FooterRepositoryProjection;
  readonly contributions: readonly CosmicFooterContribution[];
  readonly contextUsage: Host.FooterContextUsage;
  readonly host: Host.FooterHostProjection;
  readonly hyperlinks: boolean;
}

const sameRenderInputs = (left: FooterRenderInputs, right: FooterRenderInputs): boolean =>
  left.width === right.width &&
  left.config === right.config &&
  left.projection === right.projection &&
  left.contributions === right.contributions &&
  left.hyperlinks === right.hyperlinks &&
  Host.sameContextUsage(left.contextUsage, right.contextUsage) &&
  Host.sameFooterHostProjection(left.host, right.host);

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
  return lines;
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
  // Pi renders the footer on every frame, mostly with unchanged inputs.
  let rendered: { readonly inputs: FooterRenderInputs; readonly lines: readonly string[] } | undefined;

  function invalidateContextUsage(): void {
    cached = undefined;
  }

  function contextUsage(ctx: ExtensionContext | undefined, model: Host.FooterModel | undefined): Host.FooterContextUsage {
    if (!ctx) return undefined;
    const leafId = invokeHostCallback<string | null | undefined>(() => ctx.sessionManager.getLeafId(), undefined);
    if (!cached || cached.leafId !== leafId || cached.model !== model) cached = { leafId, model, usage: Host.materializeContextUsage(ctx) };
    return cached.usage;
  }

  return {
    invalidate(): void {
      cached = undefined;
      rendered = undefined;
    },
    invalidateContextUsage,
    render(width: number): string[] {
      if (width <= 0) return [];
      return invokeHostCallback(() => {
        const config = options.config();
        const ctx = invokeHostCallback<ExtensionContext | undefined>(options.ctx, undefined);
        const model = ctx ? Host.materializeModel(ctx) : undefined;
        const currentContextUsage = contextUsage(ctx, model?.source);
        const host = Host.materializeFooterHostProjection({ pi, ctx, footerData, model });
        const { contributions } = registry.snapshot();
        const projection = options.projection();
        const inputs: FooterRenderInputs = {
          width,
          config,
          projection,
          contributions,
          contextUsage: currentContextUsage,
          host,
          hyperlinks: getCapabilities().hyperlinks,
        };
        if (rendered && sameRenderInputs(rendered.inputs, inputs)) return [...rendered.lines];
        const [statuses, external] = Arr.partition(
          contributions,
          Filter.fromPredicate((entry) => entry.kind === "status"),
        );
        const placements = new Map(Arr.map(statuses, (entry) => [entry.id, entry] as const));
        const entries = [...builtinContributions(host, projection, placements), ...external];
        const text = applyTextDecorations(orderedContributions(entries, config));
        const compact = config.footer.density === "compact" || (config.footer.density === "auto" && width < 72);
        const lines = footerLines(text, width, theme, compact, currentContextUsage, projection.pullRequestUrl);
        // Wrapped metric and usage rows can exceed narrow widths by a wide grapheme.
        const clipped = Arr.map(lines, (line) => clipToWidth(line, width, ""));
        rendered = { inputs, lines: clipped };
        return [...clipped];
      }, []);
    },
  };
}
