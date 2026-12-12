import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { type JsonObject } from "pi-cosmic-core/platform/json-document";

const PREFERENCE_VERSION = 1 as const;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const ThinkingLevelSchema = Schema.Literals(THINKING_LEVELS);
export type ThinkingLevel = typeof ThinkingLevelSchema.Type;
export const decodeThinkingLevel = decodeUnknownOrUndefined(ThinkingLevelSchema);

export const DirectoryModelPreferenceSchema = Schema.Struct({
  version: Schema.Literal(PREFERENCE_VERSION),
  cwd: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  thinkingLevel: ThinkingLevelSchema,
});

export type DirectoryModelPreference = typeof DirectoryModelPreferenceSchema.Type;

// Compare only persisted fields. Read metadata and the reviewed JSON are not part of a selection.
export const equivalentPreference = (saved: SavedDirectoryModelPreference | DirectoryModelPreference, live: DirectoryModelPreference) =>
  saved.cwd === live.cwd && saved.provider === live.provider && saved.model === live.model && saved.thinkingLevel === live.thinkingLevel;

/** The fields a saved preference cannot be applied without; the rest decode independently. */
const SavedPreferenceEssentialsSchema = DirectoryModelPreferenceSchema.mapFields(Struct.omit(["thinkingLevel"]));

export type SavedDirectoryModelPreference = Effect.Success<ReturnType<typeof decodeSavedPreference>>;

/** Fails only when an essential field is unusable; a bad thinking level is reported instead. */
export const decodeSavedPreference = Effect.fn("DirectoryModelPreference.decodeSaved")(function* (document: JsonObject) {
  const essentials = yield* Schema.decodeUnknownEffect(SavedPreferenceEssentialsSchema)(document);
  const saved = document["thinkingLevel"];
  const thinkingLevel = decodeThinkingLevel(saved);
  return { ...essentials, thinkingLevel, invalidThinkingLevel: saved !== undefined && saved !== null && thinkingLevel === undefined } as const;
});

export function directoryModelPreference(cwd: string, provider: string, model: string, thinkingLevel: ThinkingLevel): DirectoryModelPreference {
  return { version: PREFERENCE_VERSION, cwd, provider, model, thinkingLevel };
}
