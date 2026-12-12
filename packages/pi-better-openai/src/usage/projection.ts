import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as MutableRef from "effect/MutableRef";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import type { ResolvedConfig } from "../config/schema.ts";
import type { UsageSnapshot } from "./format.ts";

export interface OpenAIProjection {
  readonly config: ResolvedConfig | undefined;
  readonly eligible: boolean;
  readonly modelKey: string | undefined;
  readonly snapshot: UsageSnapshot | undefined;
  readonly statusLine: string | undefined;
  readonly statusText: string;
  readonly error: string | undefined;
  readonly lastFetchAt: number | undefined;
  readonly updatedAt: number | undefined;
  readonly authPath: string | undefined;
  readonly authFound: boolean;
  readonly accountId: string | undefined;
}

export const initialProjection = (): OpenAIProjection => ({
  config: undefined,
  eligible: false,
  modelKey: undefined,
  snapshot: undefined,
  statusLine: undefined,
  statusText: "Usage unavailable",
  error: undefined,
  lastFetchAt: undefined,
  updatedAt: undefined,
  authPath: undefined,
  authFound: false,
  accountId: undefined,
});

export const hostModelKey = (ctx: ExtensionContext): string =>
  invokeHostCallback(() => {
    const model = ctx.model;
    return `${model?.provider ?? "none"}/${model?.id ?? "none"}`;
  }, "unavailable");

export const usageProjectionRef = (): MutableRef.MutableRef<OpenAIProjection> =>
  MutableRef.make(freezeSnapshot(initialProjection()));

export const resetProjection = (projection: MutableRef.MutableRef<OpenAIProjection>): void => {
  MutableRef.set(projection, freezeSnapshot(initialProjection()));
};

export function usageRefreshChanged(left: ResolvedConfig, right: ResolvedConfig): boolean {
  return (
    left.usage.refreshIntervalMs !== right.usage.refreshIntervalMs ||
    left.usage.showOnlyOnSubscriptionModels !== right.usage.showOnlyOnSubscriptionModels
  );
}

export function isOpenAISubscriptionModel(
  ctx: ExtensionContext,
  cfg: ResolvedConfig | undefined,
): boolean {
  return invokeHostCallback(() => {
    const model: Model<Api> | undefined = ctx.model;
    if (!cfg || !model || (model.provider !== "openai" && model.provider !== "openai-codex"))
      return false;
    return !cfg.usage.showOnlyOnSubscriptionModels || ctx.modelRegistry.isUsingOAuth(model);
  }, false);
}

export const HIDDEN_USAGE_STATUS_TEXT = "Switch to an OpenAI subscription model to see usage";

export function synchronizedProjection(
  state: OpenAIProjection,
  ctx: ExtensionContext,
  clearUsage: boolean,
): OpenAIProjection {
  const eligible = isOpenAISubscriptionModel(ctx, state.config);
  const modelKey = hostModelKey(ctx);
  if (!clearUsage && eligible && state.modelKey === modelKey) return state;
  return {
    ...initialProjection(),
    config: state.config,
    authPath: state.authPath,
    modelKey,
    eligible,
    statusText: eligible ? "Usage unavailable" : HIDDEN_USAGE_STATUS_TEXT,
  };
}

export function visibleStatusLine(
  ctx: ExtensionContext,
  cfg: ResolvedConfig,
  projection: MutableRef.MutableRef<OpenAIProjection>,
): string | undefined {
  const state = MutableRef.get(projection);
  return state.modelKey === hostModelKey(ctx) && isOpenAISubscriptionModel(ctx, cfg)
    ? state.statusLine
    : undefined;
}
