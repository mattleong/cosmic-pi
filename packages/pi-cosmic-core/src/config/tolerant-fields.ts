import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";

const JsonRecordSchema = Schema.Record(Schema.String, Schema.MutableJson);

export interface TolerantFieldDiagnostic {
  readonly path: string;
  readonly issue: "invalid" | "normalized";
}

export type SettingSource = "project" | "global" | "default";
export type ConfigDiagnostic = TolerantFieldDiagnostic & { readonly scope: SettingSource };

// Inspect only declared keys and successfully decoded overrides, never raw document keys.
export function fieldSources<K extends string>(
  fields: Readonly<Record<K, Schema.Decoder<unknown> | Schema.Json>>,
  project?: Partial<Record<NoInfer<K>, Schema.Json>>,
  global?: Partial<Record<NoInfer<K>, Schema.Json>>,
) {
  return Rec.map(
    fields,
    (_, key): SettingSource => (project && Object.hasOwn(project, key) ? "project" : global && Object.hasOwn(global, key) ? "global" : "default"),
  );
}

const diagnosticLimit = 32;

export function scopedDiagnostics(
  project: readonly TolerantFieldDiagnostic[] = [],
  global: readonly TolerantFieldDiagnostic[] = [],
  adjustments: readonly ConfigDiagnostic[] = [],
): readonly ConfigDiagnostic[] {
  const result: ConfigDiagnostic[] = [];
  for (const [scope, issues] of [
    ["project", project],
    ["global", global],
  ] as const) {
    for (const { path, issue } of issues) {
      if (result.length === diagnosticLimit) return result;
      result.push({ scope, path, issue });
    }
  }
  return result.concat(adjustments.slice(0, diagnosticLimit - result.length));
}

interface TolerantFieldOptions {
  readonly path?: string;
  readonly maxDiagnostics?: number;
}

type TolerantFieldSchemas = Readonly<Record<string, Schema.Decoder<unknown>>>;

type TolerantFieldValues<Fields extends TolerantFieldSchemas> = {
  readonly [Key in keyof Fields]?: Schema.Schema.Type<Fields[Key]>;
};

interface TolerantFieldResult<Fields extends TolerantFieldSchemas> {
  readonly value: TolerantFieldValues<Fields>;
  readonly diagnostics: readonly TolerantFieldDiagnostic[];
}

const decodeRoot = Schema.decodeUnknownOption(JsonRecordSchema);
export const decodeTolerantFields =
  <const Fields extends TolerantFieldSchemas>(fields: Fields, options: TolerantFieldOptions = {}) =>
  (input: unknown): TolerantFieldResult<Fields> => {
    const root = decodeRoot(input);
    const raw = Option.isSome(root) ? root.value : {};
    const prefix = options.path ? `${options.path}.` : "";
    const value: TolerantFieldValues<Fields> = {};
    const diagnostics: TolerantFieldDiagnostic[] = Option.isNone(root) ? [{ path: options.path ?? "$", issue: "invalid" }] : [];

    for (const [key, schema] of Rec.toEntries(fields)) {
      if (!Rec.has<string, Schema.MutableJson>(raw, key)) continue;
      const decoded = Schema.decodeOption(schema)(raw[key]);
      if (Option.isNone(decoded)) diagnostics.push({ path: `${prefix}${key}`, issue: "invalid" });
      else Object.defineProperty(value, key, { value: decoded.value, enumerable: true, configurable: true, writable: true });
    }

    const maxDiagnostics = Math.max(0, Math.floor(options.maxDiagnostics ?? diagnosticLimit));
    return { value, diagnostics: diagnostics.slice(0, maxDiagnostics) };
  };
