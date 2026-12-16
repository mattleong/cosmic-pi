import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyCodexRoutingHint, childOpenAIFastMode, isCanonicalCodexEndpoint, serviceTierForFastMode } from "pi-better-openai/fast-models";
import { hasObjectRuntimeType } from "pi-cosmic-core/runtime-values";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { MAX_SUBAGENT_DEPTH } from "../config/schema.ts";
import { decodeSubagentEffort } from "../domain/routing.ts";
import type { SubagentParentContext } from "../run/model.ts";

/** Read at invocation, not session activation: model, effort and branch can change in place. */
export const capturePiParentContext = (pi: ExtensionAPI, ctx: ExtensionContext): SubagentParentContext => {
  const model = ctx.model;
  const leaf = ctx.sessionManager.getLeafEntry();
  const leafId = leaf?.type === "message" && leaf.message.role === "assistant" ? (leaf.parentId ?? undefined) : leaf?.id;
  const contextTokens = invokeHostCallback(() => ctx.getContextUsage()?.tokens ?? undefined, undefined);
  return {
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile(),
    leafId,
    ...(model && { model: `${model.provider}/${model.id}` }),
    effort: decodeSubagentEffort(pi.getThinkingLevel()) ?? "high",
    ...(contextTokens !== undefined && { contextTokens }),
  };
};

/** How many levels of subagents the root lets a child start beneath it, as a decimal integer. */
export const NESTING_LEVELS_ENV = "PI_SUBAGENT_NESTING_LEVELS";

const decodeNestingLevels = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_SUBAGENT_DEPTH }))));

/** A missing or malformed value fails closed: the child can't start subagents. */
export const childNestingLevels = (environment: NodeJS.ProcessEnv): number => Option.getOrElse(decodeNestingLevels(environment[NESTING_LEVELS_ENV]), () => 0);

type RuntimeApiCredentials = Readonly<{ apiKey?: string | undefined; provider?: string | undefined }>;

export const consumeRuntimeApiCredentials = (environment: NodeJS.ProcessEnv): RuntimeApiCredentials => {
  const apiKey = environment.PI_SUBAGENT_RUNTIME_API_KEY;
  const provider = environment.PI_SUBAGENT_RUNTIME_API_PROVIDER;
  delete environment.PI_SUBAGENT_RUNTIME_API_KEY;
  delete environment.PI_SUBAGENT_RUNTIME_API_PROVIDER;
  return { apiKey, provider };
};

const isAffinityId = Schema.is(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/u)));

/**
 * Pi sets Codex's session-id after before_provider_headers. Route only the child's native Codex stream through the inherited transport id, never its Pi
 * session.
 */
export function registerChildProvider(pi: ExtensionAPI, environment: NodeJS.ProcessEnv): void {
  const { apiKey, provider } = consumeRuntimeApiCredentials(environment);
  const affinity = environment.PI_SUBAGENT_CODEX_AFFINITY;
  const target = environment.PI_SUBAGENT_CODEX_MODEL;
  delete environment.PI_SUBAGENT_CODEX_AFFINITY;
  delete environment.PI_SUBAGENT_CODEX_MODEL;
  const api = "openai-codex-responses";
  const native = isAffinityId(affinity) && target?.startsWith("openai-codex/") ? getApiProvider(api) : undefined;
  if (!native || !affinity || (provider && provider !== "openai-codex")) {
    if (apiKey && provider) pi.registerProvider(provider, { apiKey });
    return;
  }
  // A Rex pane can switch sessions in place. Only the session opened at launch is a fork.
  let forkSessionId: string | undefined;
  pi.on("session_start", (_event, ctx) => {
    forkSessionId ??= ctx.sessionManager.getSessionId();
  });
  pi.registerProvider("openai-codex", {
    ...(apiKey && { apiKey }),
    api,
    streamSimple(model, context, options) {
      const inherit =
        `${model.provider}/${model.id}` === target &&
        isCanonicalCodexEndpoint(model.baseUrl) &&
        options?.sessionId &&
        options.sessionId === forkSessionId &&
        options.cacheRetention !== "none";
      return native.streamSimple(model, context, inherit ? { ...options, sessionId: affinity } : options);
    },
  });
  // Pi cleans up by local session id. The affinity pool lives only in this child's process.
  pi.on("session_shutdown", () => cleanupSessionResources(affinity));
}

export const registerChildPiFastModeHook = (pi: ExtensionAPI, environment: NodeJS.ProcessEnv): void => {
  // A running parent may predate the tier environment and still launch with this switch.
  pi.registerFlag("pi-subagents-fast-mode", { description: "Private OpenAI priority request for this subagent", type: "boolean", default: false });
  const routedMode = environment.PI_SUBAGENT_OPENAI_FAST_MODE === undefined ? undefined : childOpenAIFastMode(environment);
  // Pi applies flags after registration, and a Rex child can switch models between requests.
  const tierFor = (model: ExtensionContext["model"]) =>
    serviceTierForFastMode(model?.provider, model?.id, routedMode ?? pi.getFlag("pi-subagents-fast-mode") === true);
  pi.on("before_provider_headers", (event, ctx) => {
    const tier = tierFor(ctx.model);
    if (tier === "ultrafast") applyCodexRoutingHint(event.headers, ctx.model, tier);
  });
  pi.on("before_provider_request", (event, ctx) => {
    const tier = tierFor(ctx.model);
    if (!tier || !event.payload || !hasObjectRuntimeType(event.payload) || Arr.isArray(event.payload)) return undefined;
    return { ...event.payload, service_tier: tier };
  });
};
