import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import type * as Path from "effect/Path";
import { AgentDirectory } from "pi-cosmic-core/platform/agent-directory";
import { type JsonDocumentStore } from "pi-cosmic-core/platform/json-document";
import { decodeTolerantFields, fieldSources, scopedDiagnostics, type ConfigDiagnostic } from "pi-cosmic-core/config/tolerant-fields";
import { makeScopedConfigStore } from "pi-cosmic-core/config/scoped-config-store";
import { normalizeConfig } from "./options.ts";
import { BackgroundTaskConfigSchema, type BackgroundTaskConfig, type BackgroundTaskSettingId, type BackgroundTaskSettingValue } from "./schema.ts";

export class BackgroundTaskConfigError extends Schema.TaggedError<BackgroundTaskConfigError, { readonly brand: unique symbol }>()("BackgroundTaskConfigError", {
  operation: Schema.String,
  path: Schema.String,
  message: Schema.String,
}) {}

// Fields decode independently: a wrong-typed value falls back alone, keeping the rest of the file.
const decodeConfigFields = decodeTolerantFields(BackgroundTaskConfigSchema.fields);

const store = makeScopedConfigStore({
  error: BackgroundTaskConfigError,
  label: "background tasks",
  spanPrefix: "BackgroundTaskConfig",
  projectConfigDirectory: CONFIG_DIR_NAME,
  basename: "pi-background-task.json",
  decode: decodeConfigFields,
  resolve: (metadata, project, global) => {
    const sources = fieldSources(BackgroundTaskConfigSchema.fields, project?.value, global?.value);
    const values = { ...global?.value, ...project?.value };
    const config = normalizeConfig(values);
    const adjustments: ConfigDiagnostic[] = [];
    for (const key of Rec.keys(BackgroundTaskConfigSchema.fields)) {
      if (values[key] !== undefined && config[key] !== values[key]) adjustments.push({ scope: sources[key], path: key, issue: "normalized" });
    }
    return { ...metadata, config, sources, diagnostics: scopedDiagnostics(project?.diagnostics, global?.diagnostics, adjustments) };
  },
});

export const { resolveConfig } = store;

export type BackgroundTaskSettingsLocation = Readonly<{ cwd: string; scope: "global" | "project" }>;

export interface BackgroundTaskSettingsFilesContract {
  readonly read: (location: BackgroundTaskSettingsLocation) => Effect.Effect<Partial<BackgroundTaskConfig>, BackgroundTaskConfigError>;
  /** Sets one field in the scope's file; `undefined` removes it so the scope inherits. */
  readonly write: <Id extends BackgroundTaskSettingId>(
    location: BackgroundTaskSettingsLocation,
    id: Id,
    value: BackgroundTaskSettingValue<Id> | undefined,
  ) => Effect.Effect<void, BackgroundTaskConfigError>;
}

export class BackgroundTaskSettingsFiles extends Context.Service<BackgroundTaskSettingsFiles, BackgroundTaskSettingsFilesContract>()(
  "pi-background-task/config/store/BackgroundTaskSettingsFiles",
) {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const directory = yield* AgentDirectory;
      const services = yield* Effect.context<JsonDocumentStore | Path.Path>();
      const pathOf = (location: BackgroundTaskSettingsLocation) =>
        store.configPaths(location.cwd, directory).pipe(Effect.map((paths) => (location.scope === "project" ? paths.project : paths.global)));
      return {
        read: (location) =>
          pathOf(location).pipe(
            Effect.flatMap(store.readConfig),
            Effect.map((decoded) => decoded?.value ?? {}),
            Effect.provide(services),
          ),
        write: (location, id, value) =>
          pathOf(location).pipe(
            Effect.flatMap((path) =>
              store.modifyConfig(path, (document) => ({
                value: undefined,
                document: value === undefined ? Rec.fromEntries(Arr.filter(Rec.toEntries(document), ([key]) => key !== id)) : { ...document, [id]: value },
              })),
            ),
            Effect.provide(services),
          ),
      };
    }),
  );
}

export class BackgroundTaskConfigStore extends Context.Service<BackgroundTaskConfigStore, BackgroundTaskConfig>()(
  "pi-background-task/config/store/BackgroundTaskConfigStore",
) {
  static readonly layer = (options: { readonly cwd: string; readonly projectTrusted: boolean }) =>
    Layer.effect(
      this,
      AgentDirectory.use((directory) => resolveConfig(options.cwd, directory, options.projectTrusted)).pipe(Effect.map(({ config }) => config)),
    );
}
