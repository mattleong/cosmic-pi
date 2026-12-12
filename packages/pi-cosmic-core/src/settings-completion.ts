import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { clipText } from "./display.ts";
import { isJsonObject, type JsonObject, type JsonValue } from "./platform/json-document.ts";
import { safeTextPrefix } from "./text.ts";
import { lastIndexOfFrom } from "./text-scan.ts";
import { findOrUndefined } from "./array.ts";

/** Completions describe each id with the short label, never the full description. */
type SettingsCompletionDescriptor = Pick<SettingsOptionDescriptor, "id" | "label" | "values">;

interface SettingsCompletionChoice {
  readonly value: string;
  readonly label: string;
  readonly description: string;
}

/** Pi's completion list gives each description about this many columns before cutting mid-word. */
const COMPLETION_DESCRIPTION_LIMIT = 20;

/** Cuts a completion description at the last whole word that fits, so the list never ends mid-word. */
const completionDescription = (text: string): string => {
  if (text.length <= COMPLETION_DESCRIPTION_LIMIT) return text;
  const head = safeTextPrefix(text, COMPLETION_DESCRIPTION_LIMIT);
  const space = lastIndexOfFrom(head, " ", COMPLETION_DESCRIPTION_LIMIT - 1);
  return space > 0
    ? `${Str.trimEnd(Fn.pipe(head, Str.slice(0, space)))}…`
    : clipText(text, COMPLETION_DESCRIPTION_LIMIT);
};

const settingChoice = (value: string, description: string): SettingsCompletionChoice => ({
  value,
  label: value,
  description,
});

const matching = (
  query: string,
  choices: ReadonlyArray<SettingsCompletionChoice>,
  prepend = "",
) => {
  const prefix = Str.toLowerCase(query);
  const matches = Arr.flatMap(choices, (choice) =>
    Fn.pipe(choice.value, Str.toLowerCase, Str.startsWith(prefix))
      ? [
          Object.assign({}, choice, {
            value: prepend + choice.value,
            label: prepend + choice.label,
            description: completionDescription(choice.description),
          }),
        ]
      : [],
  );
  return matches.length ? matches : null;
};

export const completeSettingsArguments = (
  prefix: string,
  descriptors: ReadonlyArray<SettingsCompletionDescriptor>,
  extras: ReadonlyArray<SettingsCompletionChoice> = [],
  scopes: ReadonlyArray<SettingsCompletionChoice> = [],
): SettingsCompletionChoice[] | null => {
  const normalized = Fn.pipe(prefix, Str.replace(/^\s+/, ""));
  const scoped = /^(\S+)\s+([\s\S]*)$/u.exec(normalized);
  const scope = scoped && findOrUndefined(scopes, (choice) => choice.value === scoped[1]);
  const prepend = scope ? `${scope.value} ` : "";
  const input = scoped && scope ? (scoped[2] ?? "") : normalized;
  const [head, ...rest] = Str.split(input, /\s+/);
  if (rest.length === 0 && !/\s$/.test(input)) {
    const ids = Arr.map(descriptors, ({ id, label }) => settingChoice(id, label));
    return matching(head, scope ? ids : [...ids, ...scopes, ...extras], prepend);
  }
  const key = Str.toLowerCase(head);
  const entry = findOrUndefined(descriptors, ({ id }) => Str.toLowerCase(id) === key);
  if (!entry) return null;
  return matching(
    rest[0] ?? "",
    Arr.map(entry.values ?? [], (value) => settingChoice(value, entry.label)),
    `${prepend}${entry.id} `,
  );
};

/** Available at registration time, independent of the settings picker and its write owner. */
export const settingsCommandMetadata = (
  description: string,
  descriptors: ReadonlyArray<SettingsCompletionDescriptor>,
  scopes: ReadonlyArray<{ readonly name: string; readonly description: string }>,
) => ({
  name: "settings",
  description,
  complete: (prefix: string) =>
    completeSettingsArguments(
      prefix,
      descriptors,
      [settingChoice("status", "Show current values"), settingChoice("help", "Show setting ids")],
      Arr.map(scopes, (scope) => settingChoice(scope.name, scope.description)),
    ),
});

const sectionSettingValue =
  (section: string, key: string, value: JsonValue): ((current: JsonObject) => JsonObject) =>
  (current) => {
    const existing = current[section];
    const sectionObject: JsonObject = isJsonObject(existing) ? existing : {};
    return { ...current, [section]: { ...sectionObject, [key]: value } };
  };

// A rejected value is quoted within one notice line beside its setting's name.
const REJECTED_VALUE_COLUMNS = 24;

export class InvalidSettingError extends Schema.TaggedError<
  InvalidSettingError,
  { readonly brand: unique symbol }
>()("InvalidSettingError", { id: Schema.String, message: Schema.String }) {}

export interface SettingsOptionDescriptor<Config = unknown> {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly values?: readonly string[] | undefined;
  readonly decoder: Schema.Decoder<boolean | number | string>;
  /**
   * What a free-form value must be, phrased to follow the setting's name, such as
   * `must be a duration such as 30s or 2m`. A rejected value states it in place of the generic wording.
   */
  readonly rule?: string | undefined;
  readonly currentValue: (config: Config) => string;
}

/**
 * The rule for a setting that takes one of a few words, phrased to follow its name: `must be on or
 * off`, `must be png, jpeg, or webp`. Every rejected list value reads this way.
 */
export const oneOfRule = (values: ReadonlyArray<string>): string => {
  const [last = "", ...rest] = Arr.reverse(values);
  if (rest.length === 0) return `must be ${last}`;
  return `must be ${Arr.join(Arr.reverse(rest), ", ")}${rest.length > 1 ? "," : ""} or ${last}`;
};

export const decodeSettingUpdate = <Config>(
  descriptors: ReadonlyArray<Pick<SettingsOptionDescriptor<Config>, "id" | "decoder" | "rule">>,
) =>
  Effect.fn("Settings.decodeSettingUpdate")(function* (id: string, rawValue: string) {
    const descriptor = findOrUndefined(descriptors, (entry) => entry.id === id);
    if (!descriptor)
      return yield* InvalidSettingError.make({ id, message: `Unknown setting: ${id}` });
    // Leads with the id so the settings shell can name the setting: `Label (id) <rule>`.
    const rule =
      Str.trim(descriptor.rule ?? "") ||
      `can't be set to ${clipText(Str.trim(rawValue), REJECTED_VALUE_COLUMNS)}`;
    const parsedValue = yield* Schema.decodeEffect(descriptor.decoder)(rawValue).pipe(
      Effect.mapError(() => InvalidSettingError.make({ id, message: `${id} ${rule}` })),
    );
    const separator = Fn.pipe(id, Str.indexOf("."));
    if (Option.isNone(separator))
      return (current: JsonObject): JsonObject => ({ ...current, [id]: parsedValue });
    return sectionSettingValue(
      Fn.pipe(id, Str.slice(0, separator.value)),
      Fn.pipe(id, Str.slice(separator.value + 1)),
      parsedValue,
    );
  });
