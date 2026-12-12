import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as MutableRef from "effect/MutableRef";
import { formatRelativeAge } from "pi-cosmic-core/display";
import { joinInline } from "pi-cosmic-ui/manager";
import type { CosmicFooterTextContribution as FooterTextPrimitive } from "pi-cosmic-ui/protocol";
import type { ResolvedConfig } from "../config/schema.ts";
import { fastModeMark } from "../fast/models.ts";
import { isFastActive, type FastSnapshot } from "../fast/controller.ts";
import { formatUsageStatus } from "../usage/format.ts";
import { visibleStatusLine, type OpenAIProjection } from "../usage/projection.ts";

export function fastModeFooterPrimitive(
  ctx: ExtensionContext,
  snapshot: FastSnapshot,
): FooterTextPrimitive | undefined {
  if (!isFastActive(ctx, snapshot)) return undefined;
  const mark = fastModeMark(snapshot.desiredActive);
  return {
    kind: "text",
    id: "openai.fast",
    region: "identity",
    text: mark,
    compactText: mark,
    tone: "normal",
    color: "warning",
    decorates: "effort",
    priority: 80,
    order: 110,
  };
}

const usageLabel = ({ error, updatedAt }: OpenAIProjection, now: number) => {
  if (error === undefined) return "OpenAI";
  const age = updatedAt === undefined ? undefined : formatRelativeAge(now - updatedAt);
  return `OpenAI (${joinInline(["stale", age])})`;
};

export function openAIUsageFooterPrimitive(
  ctx: ExtensionContext,
  cfg: ResolvedConfig,
  projection: MutableRef.MutableRef<OpenAIProjection>,
  now: number,
): FooterTextPrimitive | undefined {
  const text = visibleStatusLine(ctx, cfg, projection);
  if (!text) return undefined;
  return {
    kind: "text",
    id: "openai.usage",
    region: "details",
    text,
    compactText: text,
    label: usageLabel(MutableRef.get(projection), now),
    tone: "dim",
    priority: 60,
    order: 100,
  };
}

/** The usage words Pi's own status line shows when Cosmic UI's footer is inactive. */
export function openAIUsageStatusText(
  ctx: ExtensionContext,
  cfg: ResolvedConfig,
  projection: MutableRef.MutableRef<OpenAIProjection>,
  now: number,
): string | undefined {
  if (!visibleStatusLine(ctx, cfg, projection)) return undefined;
  const state = MutableRef.get(projection);
  return state.snapshot
    ? formatUsageStatus(state.snapshot, cfg.usage, now, usageLabel(state, now))
    : undefined;
}
