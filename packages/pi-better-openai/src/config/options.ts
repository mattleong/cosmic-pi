import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Str from "effect/String";
import { formatDuration } from "pi-cosmic-core/display";
import { decodeSettingUpdate, oneOfRule, type SettingsOptionDescriptor } from "pi-cosmic-core/settings-completion";
import type { ResolvedConfig } from "./schema.ts";
import { IMAGE_OUTPUT_FORMATS, IMAGE_SAVE_MODES, ImageOutputFormatSchema, ImageSaveModeSchema } from "./schema.ts";

const NonBlankStringSchema = Schema.String.check(Schema.makeFilter((value: string) => Str.trim(value).length > 0, { identifier: "NonBlankSettingString" }));

const ON_OFF_VALUES = ["on", "off"] as const;
export const formatOnOff = (value: boolean): string => (value ? "on" : "off");

/** `on`/`off`, also accepting `true`/`false` and any letter case. */
const OnOffSchema = Schema.String.check(Schema.isPattern(/^\s*(?:on|off|true|false)\s*$/iu)).pipe(
  Schema.decodeTo(Schema.Boolean, SchemaTransformation.transform({ decode: (value) => /^\s*(?:on|true)\s*$/iu.test(value), encode: formatOnOff })),
);

export const FAST_MODE_VALUES = [...ON_OFF_VALUES, "ultrafast"] as const;
export const FastModeSettingSchema = Schema.Union([
  OnOffSchema,
  Schema.Trim.pipe(Schema.decodeTo(Schema.String, SchemaTransformation.toLowerCase()), Schema.decodeTo(Schema.Literal("ultrafast"))),
]);

const DURATION_UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 } as const;
const DURATION_PATTERN = /^\s*(?:\d+(?:\.\d+)?\s*(?:ms|s|m|h)?\s*)+$/u;
const DURATION_PART = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)?/gu;

const durationMilliseconds = (value: string): number =>
  Arr.reduce(Array.from(Fn.pipe(value, Str.matchAll(DURATION_PART))), 0, (total, [, amount = "0", unit]) => {
    const scale = unit === "s" || unit === "m" || unit === "h" ? DURATION_UNITS[unit] : 1;
    return total + Number(amount) * scale;
  });

/** A duration such as `30s`, `1m 30s`, or a bare number of milliseconds. */
const DurationMillisecondsSchema = Schema.String.check(Schema.isPattern(DURATION_PATTERN)).pipe(
  Schema.decodeTo(Schema.Finite, SchemaTransformation.transform({ decode: durationMilliseconds, encode: (value) => formatDuration(value) })),
);

type Descriptor = SettingsOptionDescriptor<ResolvedConfig>;
const toggle = (id: string, label: string, read: (cfg: ResolvedConfig) => boolean, description: string): Descriptor => ({
  id,
  label,
  currentValue: (cfg) => formatOnOff(read(cfg)),
  values: ON_OFF_VALUES,
  decoder: OnOffSchema,
  rule: "must be on or off",
  description,
});
const duration = (id: string, label: string, read: (cfg: ResolvedConfig) => number, values: readonly string[], description: string): Descriptor => ({
  id,
  label,
  currentValue: (cfg) => formatDuration(read(cfg)),
  values,
  description,
  decoder: DurationMillisecondsSchema,
  rule: "must be a duration such as 30s or 2m",
});

// Each label names its setting on every surface: inside its settings group, and in help, status,
// and confirmations, where no group frames it.
export const FAST_SETTING_DESCRIPTORS: readonly Descriptor[] = [
  toggle("persistState", "Remember fast mode", (cfg) => cfg.persistState, "Keep the selected fast mode in new sessions."),
];
export const COMPACTION_SETTING_DESCRIPTORS: readonly Descriptor[] = [
  toggle(
    "compaction.enabled",
    "OpenAI compaction",
    (cfg) => cfg.compaction.enabled,
    "Use OpenAI native compaction when Pi triggers compaction for OpenAI Responses models.",
  ),
];
export const USAGE_SETTING_DESCRIPTORS: readonly Descriptor[] = [
  duration(
    "usage.refreshIntervalMs",
    "Usage refresh",
    (cfg) => cfg.usage.refreshIntervalMs,
    ["15s", "30s", "1m", "2m", "5m", "10m"],
    "How often usage refreshes.",
  ),
  toggle(
    "usage.showOnlyOnSubscriptionModels",
    "Usage on plans only",
    (cfg) => cfg.usage.showOnlyOnSubscriptionModels,
    "Show usage only when the current OpenAI model signs in with a subscription plan.",
  ),
  toggle("usage.showResetTimes", "Usage reset times", (cfg) => cfg.usage.showResetTimes, "Show when each usage window resets."),
];
const IMAGE_SETTING_DESCRIPTORS: readonly Descriptor[] = [
  toggle("image.enabled", "Image tool", (cfg) => cfg.image.enabled, "Allow image requests from the openai_image tool and /openai image."),
  {
    id: "image.defaultModel",
    label: "Image fallback model",
    currentValue: (cfg) => cfg.image.defaultModel,
    description: "Codex model that runs image requests when the current model isn't OpenAI Codex.",
    decoder: NonBlankStringSchema,
    rule: "must name a model",
  },
  {
    id: "image.defaultSave",
    label: "Save images to",
    currentValue: (cfg) => cfg.image.defaultSave,
    values: IMAGE_SAVE_MODES,
    description: "Where generated images are saved by default.",
    decoder: ImageSaveModeSchema,
    rule: oneOfRule(IMAGE_SAVE_MODES),
  },
  {
    id: "image.outputFormat",
    label: "Image format",
    currentValue: (cfg) => cfg.image.outputFormat,
    values: IMAGE_OUTPUT_FORMATS,
    description: "Generated image file format.",
    decoder: ImageOutputFormatSchema,
    rule: oneOfRule(IMAGE_OUTPUT_FORMATS),
  },
  duration("image.timeoutMs", "Image timeout", (cfg) => cfg.image.timeoutMs, ["30s", "1m", "2m", "3m", "5m"], "How long an image request may take."),
];
export const imageSettingDescriptors = (modelIds: readonly string[]): readonly SettingsOptionDescriptor<ResolvedConfig>[] =>
  modelIds.length === 0
    ? IMAGE_SETTING_DESCRIPTORS
    : Arr.map(IMAGE_SETTING_DESCRIPTORS, (descriptor) => (descriptor.id === "image.defaultModel" ? { ...descriptor, values: modelIds } : descriptor));
export const SETTINGS_OPTION_DESCRIPTORS: readonly SettingsOptionDescriptor<ResolvedConfig>[] = [
  ...FAST_SETTING_DESCRIPTORS,
  ...COMPACTION_SETTING_DESCRIPTORS,
  ...USAGE_SETTING_DESCRIPTORS,
  ...IMAGE_SETTING_DESCRIPTORS,
];

export const prepareSettingUpdate = decodeSettingUpdate(SETTINGS_OPTION_DESCRIPTORS);
