import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { splitPiModelSelector } from "../profiles/model.ts";
import { emptyUsage, type SubagentUsage } from "../run/model.ts";
import type { SessionUsageCharge } from "../run/session-usage.ts";
import { addUsage } from "../run/state.ts";

/** The `kind` of the usage entries subagent spend is recorded as. */
export const SUBAGENT_USAGE_KIND = "subagent";

type PiUsage = Parameters<ExtensionAPI["appendUsage"]>[0]["usage"];

const Count = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));
const RecordedUsage = Schema.Struct({
  input: Count,
  output: Count,
  cacheRead: Count,
  cacheWrite: Count,
  totalTokens: Count,
  cost: Schema.Struct({ total: Count }),
});
const decodeRecordedUsage = Schema.decodeUnknownOption(RecordedUsage);

/**
 * Sums every subagent usage entry in the session file, on every /tree branch, as Pi's own totals
 * do: navigating back does not refund what subagents already spent. A forked session keeps the
 * entries on its forked path.
 */
export const restoreSessionUsage = (ctx: ExtensionContext): SubagentUsage =>
  invokeHostCallback(() => {
    let total = emptyUsage();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "usage" || entry.kind !== SUBAGENT_USAGE_KIND) continue;
      const decoded = decodeRecordedUsage(entry.usage);
      if (Option.isNone(decoded)) continue;
      const { cost, ...tokens } = decoded.value;
      total = addUsage(total, { ...tokens, cost: cost.total });
    }
    return total;
  }, emptyUsage());

const perMillion = (rate: number, tokens: number): number => {
  const cost = (rate / 1_000_000) * tokens;
  return Number.isFinite(cost) && cost >= 0 ? cost : 0;
};

/**
 * Pi's usage cost: components are catalog estimates and the total is the best known figure. A
 * child reports only its total, so components come from the model's base catalog rates, or are
 * zero for a model the catalog doesn't know.
 */
const usageCost = (
  ctx: ExtensionContext,
  provider: string,
  model: string,
  usage: SubagentUsage,
): PiUsage["cost"] => {
  const rates = invokeHostCallback(() => ctx.modelRegistry.find(provider, model)?.cost, undefined);
  return {
    input: rates ? perMillion(rates.input, usage.input) : 0,
    output: rates ? perMillion(rates.output, usage.output) : 0,
    cacheRead: rates ? perMillion(rates.cacheRead, usage.cacheRead) : 0,
    cacheWrite: rates ? perMillion(rates.cacheWrite, usage.cacheWrite) : 0,
    total: usage.cost ?? 0,
  };
};

/**
 * Appends settled usage to the session it was spent in as Pi usage entries, which Pi's footer,
 * session stats, and per-model breakdown count. A replaced or reloaded extension context throws,
 * and a write for another session is dropped rather than misattributed.
 */
export const sessionUsageRecorder = (
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): ((charge: SessionUsageCharge) => void) => {
  const sessionId = invokeHostCallback(() => ctx.sessionManager.getSessionId(), undefined);
  return ({ model: selector, note, usage }) =>
    invokeHostCallback(() => {
      if (sessionId === undefined || ctx.sessionManager.getSessionId() !== sessionId) return;
      const { provider, model } = splitPiModelSelector(selector) ?? {
        provider: "unknown",
        model: selector,
      };
      pi.appendUsage({
        kind: SUBAGENT_USAGE_KIND,
        provider,
        model,
        usage: {
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          totalTokens: usage.totalTokens,
          cost: usageCost(ctx, provider, model, usage),
        },
        ...(note && { note }),
      });
    }, undefined);
};
