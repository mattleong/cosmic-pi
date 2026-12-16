import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";

export const RESOLVED_SUBAGENT_CONTEXT_MODES = ["fresh", "fork"] as const;
export type ResolvedSubagentContextMode = (typeof RESOLVED_SUBAGENT_CONTEXT_MODES)[number];
export const SUBAGENT_CONTEXT_MODES = ["auto", ...RESOLVED_SUBAGENT_CONTEXT_MODES] as const;
export type SubagentContextMode = (typeof SUBAGENT_CONTEXT_MODES)[number];
export const SUBAGENT_WRITE_INTENTS = ["read-only", "writer"] as const;
export type SubagentWriteIntent = (typeof SUBAGENT_WRITE_INTENTS)[number];

export const SUBAGENT_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type SubagentEffort = (typeof SUBAGENT_EFFORTS)[number];

/**
 * The supported effort nearest to `effort`, the way Pi clamps thinking levels: the next higher supported level, else the next lower one. Unchanged when nothing
 * is supported.
 */
export const clampSubagentEffort = (effort: SubagentEffort, supported: ReadonlyArray<SubagentEffort>): SubagentEffort => {
  if (supported.includes(effort)) return effort;
  const index = SUBAGENT_EFFORTS.indexOf(effort);
  return Fn.pipe(
    Arr.findFirst(SUBAGENT_EFFORTS.slice(index + 1), (candidate) => supported.includes(candidate)),
    Option.orElse(() => Arr.findLast(SUBAGENT_EFFORTS.slice(0, index), (candidate) => supported.includes(candidate))),
    Option.getOrElse(() => effort),
  );
};

export const decodeSubagentEffort = Fn.flow(decodeUnknownOrUndefined(Schema.String), (text): SubagentEffort | undefined => {
  if (text === undefined) return undefined;
  const normalized = Fn.pipe(text, Str.trim, Str.toLowerCase);
  return SUBAGENT_EFFORTS.find((effort) => effort === normalized);
});
