import * as Predicate from "effect/Predicate";
import { hostObject, ownField, type HostObject } from "../../../shared/untrusted-value";
import {
  getWriteDiffGuard,
  getWriteDiffSkipReason,
  hasWriteDiffSizeEvidence,
} from "../../../write/diff";
import { getCodePreviewBeforeWrite } from "../../../write/preview-execution";
import type { PreviewContext, RendererState } from "./types";

const BEFORE_SNAPSHOT = "codePreviewWriteBeforeSnapshot";

function writeBeforeSnapshot(
  state: RendererState,
  toolCallId: string | undefined,
  details: HostObject | undefined,
): HostObject | undefined {
  // @effect-diagnostics-next-line preferEffectRecord:off -- RendererState is an interface, not a record.
  if (Object.hasOwn(state, BEFORE_SNAPSHOT)) return state[BEFORE_SNAPSHOT];
  const before = getCodePreviewBeforeWrite(toolCallId, details);
  state[BEFORE_SNAPSHOT] = before;
  return before;
}

type WriteDiffPlan =
  | { readonly kind: "skipped"; readonly reason: string; readonly measured: boolean }
  | { readonly kind: "unknown" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "guarded"; readonly guard: "size" | "complexity" }
  | { readonly kind: "diff"; readonly previous: string; readonly content: string };

export function writeDiffPlan(
  { state, toolCallId, args }: PreviewContext,
  details: HostObject | undefined,
): WriteDiffPlan {
  const before = writeBeforeSnapshot(state, toolCallId, details);
  const content = ownField(hostObject(args), "content");
  if (!Predicate.isString(content)) return { kind: "unknown" };
  const reason = getWriteDiffSkipReason(before, content);
  if (reason !== undefined)
    return { kind: "skipped", reason, measured: hasWriteDiffSizeEvidence(before) };
  const previous = ownField(before, "content");
  if (!Predicate.isString(previous)) return { kind: "unknown" };
  if (previous === content) return { kind: "unchanged" };
  const guard = getWriteDiffGuard(previous, content);
  return guard ? { kind: "guarded", guard } : { kind: "diff", previous, content };
}
