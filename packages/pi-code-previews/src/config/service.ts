import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { AgentDirectory } from "pi-cosmic-core/platform/agent-directory";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import {
  isJsonObject,
  JsonDocumentStore,
  type JsonDocumentModification,
  type JsonObject,
} from "pi-cosmic-core/platform/json-document";
import { JsonDocumentError } from "pi-cosmic-core/platform/errors";
import {
  flushSettingsCoordinator,
  type SettingsAdmission,
  withSettingsCoordinator,
} from "./coordinator";
import { defaultCodePreviewSettings } from "./defaults";
import { CODE_PREVIEW_SETTING_KEYS, CodePreviewSettingsSchema } from "./schema";
import type { CodePreviewSettings } from "./schema";
import {
  cloneCodePreviewSettings,
  setCodePreviewSettings,
  setCodePreviewSettingsProblems,
} from "./state";
import { normalizeSettingsWithDiagnostics } from "./values";

type SettingsSaveContext = {
  readonly globalBaseline: CodePreviewSettings;
  readonly baseline: CodePreviewSettings;
  readonly loaded: CodePreviewSettings;
};

export type SettingsLoadProblem = {
  readonly path: string;
  readonly fields?: readonly string[];
};

/** A trusted project's settings load from its working directory, which the caller supplies. */
export type LoadSettingsOptions =
  | { readonly projectCwd?: string | undefined; readonly projectTrusted?: false | undefined }
  | { readonly projectCwd: string; readonly projectTrusted: true };

type SettingKey = keyof CodePreviewSettings;

export class CodePreviewSettingsSuperseded extends Schema.TaggedError<
  CodePreviewSettingsSuperseded,
  { readonly brand: unique symbol }
>()("CodePreviewSettingsSuperseded", { message: Schema.String }) {}

type SettingsWriteError = JsonDocumentError | CodePreviewSettingsSuperseded;

interface SaveSettingsOptions {
  readonly rehydrate?: LoadSettingsOptions;
  readonly previous?: CodePreviewSettings;
  readonly editedKeys?: readonly SettingKey[];
}

export interface CodePreviewSettingsServiceContract {
  readonly load: (
    admission: SettingsAdmission,
    options?: LoadSettingsOptions,
  ) => Effect.Effect<CodePreviewSettings>;
  readonly save: (
    settings: CodePreviewSettings,
    admission: SettingsAdmission,
    options?: SaveSettingsOptions,
  ) => Effect.Effect<void, SettingsWriteError>;
  readonly reset: (
    admission: SettingsAdmission,
    options?: SaveSettingsOptions,
  ) => Effect.Effect<void, SettingsWriteError>;
  readonly flush: Effect.Effect<void>;
}

const decodeCommittedSettings = (settings: CodePreviewSettings, settingsPath: string) =>
  Schema.decodeEffect(CodePreviewSettingsSchema)(settings).pipe(
    Effect.map(cloneCodePreviewSettings),
    Effect.mapError(() =>
      JsonDocumentError.make({
        operation: "validate",
        path: settingsPath,
        message: "Code Previews settings are invalid.",
      }),
    ),
  );

function withoutKnownSettings(latest: JsonObject): JsonObject {
  const document = { ...latest };
  for (const key of CODE_PREVIEW_SETTING_KEYS) delete document[key];
  return document;
}

function settingsDocument(
  settings: CodePreviewSettings,
  context: SettingsSaveContext,
  latestGlobalDocument: JsonObject,
  editedKeys: readonly SettingKey[],
): JsonObject {
  const document = withoutKnownSettings(latestGlobalDocument);
  for (const key of CODE_PREVIEW_SETTING_KEYS) {
    const value = latestGlobalDocument[key];
    if (value !== undefined) document[key] = value;
  }
  for (const key of editedKeys) {
    const value = settings[key];
    if (
      Equal.equals(value, context.baseline[key]) &&
      Equal.equals(value, context.globalBaseline[key])
    )
      delete document[key];
    else document[key] = value;
  }
  return document;
}

function nestedCodePreviewSettings(document: JsonObject): JsonObject {
  const nested = document.codePreview;
  return isJsonObject(nested) ? nested : {};
}

export class CodePreviewSettingsService extends Context.Service<
  CodePreviewSettingsService,
  CodePreviewSettingsServiceContract
>()("pi-code-previews/config/service/CodePreviewSettingsService") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const agentDir = yield* AgentDirectory;
      const documents = yield* JsonDocumentStore;
      const path = yield* Path.Path;
      const flatSettingsPath = path.join(agentDir, "code-previews.json");
      const state = yield* Ref.make(
        freezeSnapshot<SettingsSaveContext>({
          globalBaseline: defaultCodePreviewSettings,
          baseline: defaultCodePreviewSettings,
          loaded: defaultCodePreviewSettings,
        }),
      );

      const readFile = (settingsPath: string) =>
        documents.readObject(settingsPath).pipe(
          Effect.map((document) => ({ settingsPath, document, readable: true })),
          Effect.catchTag("JsonDocumentError", () =>
            Effect.succeed({ settingsPath, document: undefined, readable: false }),
          ),
        );

      const loadSaveContext = Effect.fn("CodePreviewSettings.loadSaveContext")(function* (
        options: LoadSettingsOptions,
      ) {
        // Only raw reads overlap. Trust admission, fallback decoding, diagnostics, and the
        // coordinator's whole load/save permit retain their original ordering.
        const files = yield* Effect.all(
          {
            global: readFile(path.join(agentDir, "settings.json")),
            project: options.projectTrusted
              ? readFile(path.join(options.projectCwd, ".pi", "settings.json"))
              : Effect.void,
            flat: readFile(flatSettingsPath),
          },
          { concurrency: "unbounded" },
        );
        const problems: SettingsLoadProblem[] = [];
        const resolve = Effect.fn("CodePreviewSettings.resolveFile")(function* (
          { settingsPath, readable, document }: Effect.Success<ReturnType<typeof readFile>>,
          fallback: CodePreviewSettings,
          extract: (file: JsonObject) => JsonObject = nestedCodePreviewSettings,
        ) {
          if (!readable) {
            problems.push({ path: settingsPath });
            yield* Effect.logWarning(
              "Failed to load Code Previews settings; ignoring that document.",
            );
          }
          if (!document) return fallback;
          const { settings, diagnostics } = normalizeSettingsWithDiagnostics(
            extract(document),
            fallback,
          );
          if (diagnostics.length) {
            const paths = Arr.map(diagnostics, (diagnostic) => diagnostic.path);
            yield* Effect.logWarning(
              `Ignored invalid Code Previews setting fields: ${Arr.join(paths, ", ")}.`,
            );
            const fields = Arr.flatMap(paths, (field) =>
              Fn.pipe(field, Str.startsWith("settings."))
                ? [Fn.pipe(field, Str.slice("settings.".length))]
                : [],
            );
            problems.push({ path: settingsPath, ...(fields.length > 0 && { fields }) });
          }
          return settings;
        });
        const globalBaseline = yield* resolve(files.global, defaultCodePreviewSettings);
        const baseline =
          files.project !== undefined
            ? yield* resolve(files.project, globalBaseline)
            : globalBaseline;
        const loaded = yield* resolve(files.flat, baseline, Fn.identity);
        return { context: { globalBaseline, baseline, loaded }, problems };
      });

      const commit = (context: SettingsSaveContext, publication: () => void) =>
        Ref.set(state, freezeSnapshot(context)).pipe(
          Effect.andThen(Effect.sync(publication)),
          Effect.uninterruptible,
        );

      const modify = (
        admission: SettingsAdmission,
        options: SaveSettingsOptions,
        edit: { settings: CodePreviewSettings } | "reset",
      ) =>
        withSettingsCoordinator(admission, (coordinator) =>
          Effect.gen(function* () {
            let current = yield* Ref.get(state);
            if (options.rehydrate !== undefined) {
              const { context } = yield* loadSaveContext(options.rehydrate);
              current = freezeSnapshot(context);
              yield* Ref.set(state, current);
            }
            const previous = options.previous ?? current.loaded;
            const loaded =
              edit === "reset"
                ? undefined
                : yield* decodeCommittedSettings(edit.settings, flatSettingsPath);
            // Explicit assignments remain edits even while pending saves make the snapshot stale.
            const keys = loaded
              ? (options.editedKeys ??
                Arr.filter(
                  CODE_PREVIEW_SETTING_KEYS,
                  (key) => !Equal.equals(loaded[key], previous[key]),
                ))
              : CODE_PREVIEW_SETTING_KEYS;
            // A later admission may win the settings permit first; it then owns the keys it edited.
            if (coordinator.isSuperseded(keys))
              return yield* CodePreviewSettingsSuperseded.make({
                message: "A newer change to the same setting was saved first",
              });
            yield* documents.modifyObject(flatSettingsPath, (latest) =>
              Effect.sync(() => {
                const document = loaded
                  ? settingsDocument(loaded, current, latest, keys)
                  : withoutKnownSettings(latest);
                const resolve = (baseline: CodePreviewSettings) =>
                  normalizeSettingsWithDiagnostics(document, baseline).settings;
                const committed = { ...current, loaded: resolve(current.baseline) };
                return {
                  value: committed,
                  document,
                  write: !Equal.equals(document, latest),
                  afterCommit: commit(committed, () =>
                    coordinator.publishEdit(keys, current.baseline, (baseline) =>
                      setCodePreviewSettings(resolve(baseline)),
                    ),
                  ),
                } satisfies JsonDocumentModification<SettingsSaveContext>;
              }).pipe(Effect.tap((change) => (change.write ? Effect.void : change.afterCommit))),
            );
            return undefined;
          }),
        );

      return CodePreviewSettingsService.of({
        load: (admission, options = {}) =>
          withSettingsCoordinator(admission, (coordinator) =>
            loadSaveContext(options).pipe(
              Effect.tap(({ context, problems }) =>
                commit(context, () =>
                  coordinator.publishIfCurrent(context.baseline, () => {
                    setCodePreviewSettings(context.loaded);
                    setCodePreviewSettingsProblems(problems);
                  }),
                ),
              ),
              Effect.map(({ context }) => cloneCodePreviewSettings(context.loaded)),
            ),
          ),
        save: (settings, admission, options = {}) => modify(admission, options, { settings }),
        reset: (admission, options = {}) => modify(admission, options, "reset"),
        flush: flushSettingsCoordinator,
      });
    }),
  );
}
