import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { AgentDirectory } from "pi-cosmic-core/platform/agent-directory";
import { commitPreferredScope, makeScopedConfigStore, type ScopedConfigMetadata } from "pi-cosmic-core/config/scoped-config-store";
import { decodeTolerantFields, fieldSources, scopedDiagnostics, type TolerantFieldDiagnostic } from "pi-cosmic-core/config/tolerant-fields";
import { isJsonObject, type JsonDocumentStore, type JsonObject } from "pi-cosmic-core/platform/json-document";
import { DEFAULT_CONFIG, FooterDensitySchema, type ResolvedCosmicUiConfig } from "./schema.ts";

export const CONFIG_BASENAME = "pi-cosmic-ui.json";

export class CosmicUiConfigError extends Schema.TaggedError<CosmicUiConfigError, { readonly brand: unique symbol }>()("CosmicUiConfigError", {
  operation: Schema.String,
  path: Schema.String,
  message: Schema.String,
}) {}

const decodeRoot = decodeTolerantFields({ footer: Schema.Record(Schema.String, Schema.Unknown) });
const decodeFooter = decodeTolerantFields(
  { enabled: Schema.Boolean, density: FooterDensitySchema, order: Schema.Array(Schema.Unknown), hidden: Schema.Array(Schema.Unknown) },
  { path: "footer" },
);

function decodeConfig(value: JsonObject) {
  const root = decodeRoot(value);
  const decoded = decodeFooter(root.value.footer ?? {});
  const diagnostics: TolerantFieldDiagnostic[] = [...root.diagnostics, ...decoded.diagnostics];
  const { order, hidden, ...footer } = decoded.value;
  const list = (values: readonly unknown[], path: string) => {
    const strings = values.filter(Predicate.isString);
    if (strings.length !== values.length) diagnostics.push({ path, issue: "normalized" });
    return strings;
  };
  return { diagnostics, footer: { ...footer, ...(order && { order: list(order, "footer.order") }), ...(hidden && { hidden: list(hidden, "footer.hidden") }) } };
}

type CosmicUiConfigFile = ReturnType<typeof decodeConfig>;

const resolveDocuments = (
  metadata: ScopedConfigMetadata,
  project: CosmicUiConfigFile | undefined,
  global: CosmicUiConfigFile | undefined,
): ResolvedCosmicUiConfig => {
  const footer = Object.assign({}, DEFAULT_CONFIG.footer, global?.footer, project?.footer);
  return {
    ...metadata,
    diagnostics: scopedDiagnostics(project?.diagnostics, global?.diagnostics),
    sources: { footer: fieldSources(DEFAULT_CONFIG.footer, project?.footer, global?.footer) },
    footer: { ...footer, order: [...footer.order], hidden: [...footer.hidden] },
  };
};

const store = makeScopedConfigStore({
  error: CosmicUiConfigError,
  label: "Cosmic UI",
  spanPrefix: "CosmicUiConfig",
  projectConfigDirectory: CONFIG_DIR_NAME,
  basename: CONFIG_BASENAME,
  decode: decodeConfig,
  resolve: resolveDocuments,
});

export const { configPaths, resolveConfig } = store;

export type CosmicUiConfigAfterCommit = (config: ResolvedCosmicUiConfig) => Effect.Effect<void>;
export type FooterPatch = Partial<Pick<ResolvedCosmicUiConfig["footer"], "enabled" | "density">>;

const noAfterCommit: CosmicUiConfigAfterCommit = () => Effect.void;

const modifyFooterConfig = Effect.fn("pi-cosmic-ui.config.modify-footer")(function* (
  fresh: ResolvedCosmicUiConfig,
  update: (footer: JsonObject, fallback: JsonObject | undefined) => JsonObject,
  afterCommit: CosmicUiConfigAfterCommit,
) {
  return yield* commitPreferredScope(
    store,
    fresh,
    (raw, fallback) => {
      const footer = update(isJsonObject(raw.footer) ? raw.footer : {}, fallback);
      return Rec.isEmptyRecord(footer) ? Rec.filter(raw, (_value, key) => key !== "footer") : { ...raw, footer };
    },
    afterCommit,
    { fallbackWarning: "Unable to read a Cosmic UI configuration document." },
  ).pipe(Effect.mapError(store.errorFactory("update", fresh.configPath)));
});

export const updateFooterConfig = Effect.fn("pi-cosmic-ui.config.update-footer")(function* (
  cwd: string,
  agentDir: string,
  patch: FooterPatch,
  projectTrusted: boolean = false,
  afterCommit: CosmicUiConfigAfterCommit = noAfterCommit,
) {
  return yield* modifyFooterConfig(
    yield* resolveConfig(cwd, agentDir, projectTrusted),
    (footer) => {
      const updated: JsonObject = { ...footer };
      if (patch.enabled !== undefined) updated.enabled = patch.enabled;
      if (patch.density !== undefined) updated.density = patch.density;
      return updated;
    },
    afterCommit,
  );
});

export const setFooterVisibility = Effect.fn("pi-cosmic-ui.config.set-visibility")(function* (
  cwd: string,
  agentDir: string,
  id: string,
  visible: boolean,
  projectTrusted: boolean = false,
  afterCommit: CosmicUiConfigAfterCommit = noAfterCommit,
) {
  return yield* modifyFooterConfig(
    yield* resolveConfig(cwd, agentDir, projectTrusted),
    (footer, fallback) => {
      const inherited = decodeConfig(fallback ?? {}).footer.hidden ?? DEFAULT_CONFIG.footer.hidden;
      const hidden = new Set(decodeConfig({ footer }).footer.hidden ?? inherited);
      if (visible) hidden.delete(id);
      else hidden.add(id);
      // Nothing hidden and nothing to override: leave the key out rather than save `[]`.
      return hidden.size > 0 || inherited.length > 0 ? { ...footer, hidden: [...hidden] } : Rec.filter(footer, (_value, key) => key !== "hidden");
    },
    afterCommit,
  );
});

export class CosmicUiConfigStore extends Context.Service<CosmicUiConfigStore>()("pi-cosmic-ui/config/store/CosmicUiConfigStore", {
  make: Effect.gen(function* () {
    const agentDir = yield* AgentDirectory;
    const provide = Effect.provideContext(yield* Effect.context<JsonDocumentStore | Path.Path>());
    return {
      resolve: (cwd: string, projectTrusted: boolean) => provide(resolveConfig(cwd, agentDir, projectTrusted)),
      updateFooter: (cwd: string, patch: FooterPatch, projectTrusted: boolean, afterCommit: CosmicUiConfigAfterCommit) =>
        provide(updateFooterConfig(cwd, agentDir, patch, projectTrusted, afterCommit)),
      setVisibility: (cwd: string, id: string, visible: boolean, projectTrusted: boolean, afterCommit: CosmicUiConfigAfterCommit) =>
        provide(setFooterVisibility(cwd, agentDir, id, visible, projectTrusted, afterCommit)),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
