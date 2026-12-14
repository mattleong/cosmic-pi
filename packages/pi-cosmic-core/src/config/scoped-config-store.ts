import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import { type JsonDocumentModification, type JsonObject, JsonDocumentStore } from "../platform/json-document.ts";
import { configDocumentErrorFactory, type ConfigDocumentErrorClass } from "./document-ops.ts";
import type { ConfigDiagnostic } from "./tolerant-fields.ts";

interface ScopedDocumentPaths {
  readonly project: string;
  readonly global: string;
}

export interface ScopedConfigMetadata {
  readonly diagnostics?: readonly ConfigDiagnostic[];
  readonly configPath: string;
  readonly projectConfigPath: string;
  readonly globalConfigPath: string;
  readonly projectConfigExists: boolean;
  readonly globalConfigExists: boolean;
}

const scopeMetadata = (
  projectConfigPath: string,
  globalConfigPath: string,
  projectConfigExists: boolean,
  globalConfigExists: boolean,
): ScopedConfigMetadata => ({
  configPath: projectConfigExists ? projectConfigPath : globalConfigPath,
  projectConfigPath,
  globalConfigPath,
  projectConfigExists,
  globalConfigExists,
});

export interface ScopedConfigStoreOptions<File, Resolved extends ScopedConfigMetadata, E> {
  readonly error: ConfigDocumentErrorClass<E>;
  readonly label: string;
  readonly spanPrefix: string;
  readonly projectConfigDirectory: string;
  readonly basename: string;
  readonly decode: (value: JsonObject) => File;
  readonly defaultDocument?: () => JsonObject;
  readonly resolve: (metadata: ScopedConfigMetadata, project: File | undefined, global: File | undefined) => Resolved;
}

export type ScopedConfigStore<File, Resolved extends ScopedConfigMetadata, E> = ReturnType<typeof makeScopedConfigStore<File, Resolved, E>>;

export const makeScopedConfigStore = <File, Resolved extends ScopedConfigMetadata, E>(options: ScopedConfigStoreOptions<File, Resolved, E>) => {
  const { decode, defaultDocument, resolve, spanPrefix } = options;
  const errorFactory = configDocumentErrorFactory(options.error, options.label);

  const configPaths = Effect.fn(`${spanPrefix}.configPaths`)((cwd: string, agentDir: string) =>
    Path.Path.useSync(
      (path): ScopedDocumentPaths => ({
        project: path.join(cwd, options.projectConfigDirectory, "extensions", options.basename),
        global: path.join(agentDir, "extensions", options.basename),
      }),
    ),
  );

  const readObject = (path: string) => JsonDocumentStore.use((documents) => documents.readObject(path).pipe(Effect.mapError(errorFactory("read", path))));

  const readRawConfig = Effect.fn(`${spanPrefix}.readRawConfig`)((path: string) => readObject(path).pipe(Effect.map((value): JsonObject => value ?? {})));

  const readConfig = Effect.fn(`${spanPrefix}.readConfig`)((path: string) =>
    readObject(path).pipe(Effect.map((raw) => (raw === undefined ? undefined : decode(raw)))),
  );

  const modifyConfig = Effect.fn(`${spanPrefix}.modifyConfig`)(
    <A, AfterCommitR = never>(
      path: string,
      modify: (document: JsonObject, fallback: JsonObject | undefined) => JsonDocumentModification<A, AfterCommitR>,
      fallback: Effect.Effect<JsonObject | undefined, E, JsonDocumentStore> = Effect.undefined,
    ) =>
      JsonDocumentStore.use((documents) =>
        documents
          .modifyObject(path, (document) =>
            fallback.pipe(Effect.flatMap((global) => Effect.try({ try: () => modify(document, global), catch: errorFactory("write", path) }))),
          )
          .pipe(Effect.mapError((error) => (Predicate.isTagged(error, "JsonDocumentError") ? errorFactory("write", path)() : error))),
      ),
  );

  const exists = (path: string) => JsonDocumentStore.use((documents) => documents.exists(path).pipe(Effect.mapError(errorFactory("inspect", path))));

  const warning = `Unable to read a ${options.label} configuration document.`;
  const readIfPresent = (path: string, present: boolean, scope: keyof ScopedDocumentPaths) =>
    present ? readConfig(path).pipe(Effect.catch(() => Effect.logWarning(`${warning} Scope: ${scope}.`).pipe(Effect.as(undefined)))) : Effect.undefined;

  const resolveConfig = Effect.fn(`${spanPrefix}.resolveConfig`)(function* (cwd: string, agentDir: string, projectTrusted = false) {
    const paths = yield* configPaths(cwd, agentDir);
    const [projectExists, globalFound] = yield* Effect.all([projectTrusted === true ? exists(paths.project) : Effect.succeed(false), exists(paths.global)], {
      concurrency: 2,
    });
    let globalExists = globalFound;
    let globalReadable = globalFound;
    if (!projectExists && !globalExists && defaultDocument !== undefined) {
      globalReadable = yield* JsonDocumentStore.use((documents) =>
        documents
          .modifyObject(paths.global, (document, present) => Effect.succeed({ value: true, document: present ? document : defaultDocument(), write: !present }))
          .pipe(
            Effect.catchIf(
              (error) => error.operation === "read" || error.operation === "decode",
              () => Effect.logWarning(`${warning} Scope: global.`).pipe(Effect.as(false)),
            ),
            Effect.mapError(errorFactory("write", paths.global)),
          ),
      );
      globalExists = globalReadable || (yield* exists(paths.global));
    }
    const [project, global] = yield* Effect.all(
      [readIfPresent(paths.project, projectExists, "project"), readIfPresent(paths.global, globalReadable, "global")],
      { concurrency: 2 },
    );
    const resolved = resolve(scopeMetadata(paths.project, paths.global, projectExists, globalExists), project, global);
    if (resolved.diagnostics?.length) {
      const fields = resolved.diagnostics.map(({ scope, path, issue }) => `${scope}.${path} (${issue})`);
      yield* Effect.logWarning(`${options.label} configuration: ${fields.join(", ")}`);
    }
    return resolved;
  });

  const resolveCommittedConfig = (current: Resolved, committed: JsonObject, fallback: JsonObject | undefined): Resolved => {
    const project = current.projectConfigExists;
    const metadata = scopeMetadata(current.projectConfigPath, current.globalConfigPath, project, !project || fallback !== undefined);
    const committedFile = decode(committed);
    const fallbackFile = fallback === undefined ? undefined : decode(fallback);
    return project ? resolve(metadata, committedFile, fallbackFile) : resolve(metadata, fallbackFile, committedFile);
  };

  return { errorFactory, configPaths, readObject, readRawConfig, readConfig, modifyConfig, resolveConfig, resolveCommittedConfig } as const;
};

export type PreferredScopeStore<Resolved extends ScopedConfigMetadata, E> = Pick<
  ScopedConfigStore<unknown, Resolved, E>,
  "readObject" | "modifyConfig" | "resolveCommittedConfig"
>;

export const commitPreferredScope = Effect.fn("ScopedConfig.commitPreferredScope")(function* <Resolved extends ScopedConfigMetadata, E, R = never>(
  store: PreferredScopeStore<Resolved, E>,
  current: Resolved,
  change: (document: JsonObject, fallback: JsonObject | undefined) => JsonObject,
  afterCommit: (next: Resolved) => Effect.Effect<void, never, R>,
  options: { readonly fallbackWarning?: string; readonly shouldWrite?: (latest: Resolved) => boolean } = {},
): Effect.fn.Return<Resolved, E, JsonDocumentStore | R> {
  const { fallbackWarning } = options;
  // Sample inheritance after acquiring the target lock. A global file may have appeared
  // while waiting; use the same snapshot for the edit and its published resolution.
  const read = current.projectConfigExists ? store.readObject(current.globalConfigPath) : Effect.undefined;
  return yield* store.modifyConfig(
    current.configPath,
    (document, fallback) => {
      if (options.shouldWrite) {
        const latest = store.resolveCommittedConfig(current, document, fallback);
        if (!options.shouldWrite(latest)) return { value: latest, document, write: false };
      }
      const committed = change(document, fallback);
      const next = store.resolveCommittedConfig(current, committed, fallback);
      return { value: next, document: committed, afterCommit: afterCommit(next) };
    },
    fallbackWarning === undefined
      ? read
      : read.pipe(Effect.catch(() => Effect.logWarning(fallbackWarning).pipe(Effect.as(current.globalConfigExists ? {} : undefined)))),
  );
});
