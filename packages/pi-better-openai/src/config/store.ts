import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Num from "effect/Number";
import type * as Path from "effect/Path";
import * as Rec from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { AgentDirectory } from "pi-cosmic-core/platform/agent-directory";
import { commitPreferredScope, makeScopedConfigStore, type ScopedConfigMetadata } from "pi-cosmic-core/config/scoped-config-store";
import {
  decodeTolerantFields,
  fieldSources,
  scopedDiagnostics,
  type ConfigDiagnostic,
  type TolerantFieldDiagnostic,
} from "pi-cosmic-core/config/tolerant-fields";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { type JsonDocumentStore, type JsonObject } from "pi-cosmic-core/platform/json-document";
import type { OpenAIFastMode } from "../fast/models.ts";
import { prepareSettingUpdate } from "./options.ts";
import * as Config from "./schema.ts";

export class OpenAIConfigError extends Schema.TaggedError<OpenAIConfigError, { readonly brand: unique symbol }>()("OpenAIConfigError", {
  operation: Schema.String,
  path: Schema.String,
  message: Schema.String,
}) {}

const section = Schema.Record(Schema.String, Schema.Unknown);
const rootSettings = { persistState: Schema.Boolean, desiredActive: Schema.Union([Schema.Boolean, Schema.Literal("ultrafast")]) };
const decodeRoot = decodeTolerantFields({ ...rootSettings, usage: section, compaction: section, image: section });
const decodeUsage = decodeTolerantFields(
  { refreshIntervalMs: Schema.Finite, showOnlyOnSubscriptionModels: Schema.Boolean, showResetTimes: Schema.Boolean },
  { path: "usage" },
);
const decodeCompaction = decodeTolerantFields({ enabled: Schema.Boolean }, { path: "compaction" });
const decodeImage = decodeTolerantFields(
  {
    enabled: Schema.Boolean,
    defaultModel: Schema.Trim.check(Schema.isNonEmpty()),
    defaultSave: Config.ImageSaveModeSchema,
    outputFormat: Config.ImageOutputFormatSchema,
    timeoutMs: Schema.Finite,
  },
  { path: "image" },
);

function decodeConfig(value: JsonObject) {
  const decoded = decodeRoot(value);
  const { usage: rawUsage, compaction: rawCompaction, image: rawImage, ...root } = decoded.value;
  const { value: usage, diagnostics: usageIssues } = decodeUsage(rawUsage ?? {});
  const { value: compaction, diagnostics: compactionIssues } = decodeCompaction(rawCompaction ?? {});
  const { value: image, diagnostics: imageIssues } = decodeImage(rawImage ?? {});
  const diagnostics: TolerantFieldDiagnostic[] = [...decoded.diagnostics, ...usageIssues, ...compactionIssues, ...imageIssues];
  if (image.defaultModel !== undefined && image.defaultModel !== rawImage?.defaultModel) diagnostics.push({ path: "image.defaultModel", issue: "normalized" });
  return {
    diagnostics,
    value: {
      ...root,
      ...(!Rec.isEmptyRecord<string, unknown>(usage) && { usage }),
      ...(!Rec.isEmptyRecord<string, unknown>(compaction) && { compaction }),
      ...(!Rec.isEmptyRecord<string, unknown>(image) && { image }),
    },
  };
}

type ConfigFile = ReturnType<typeof decodeConfig>;
function resolveConfigFiles(metadata: ScopedConfigMetadata, local: ConfigFile | undefined, shared: ConfigFile | undefined): Config.ResolvedConfig {
  const project = local?.value;
  const global = shared?.value;
  const sources = {
    ...fieldSources(rootSettings, project, global),
    usage: fieldSources(Config.DEFAULT_USAGE_CONFIG, project?.usage, global?.usage),
    compaction: fieldSources(Config.DEFAULT_COMPACTION_CONFIG, project?.compaction, global?.compaction),
    image: fieldSources(Config.DEFAULT_IMAGE_CONFIG, project?.image, global?.image),
  };
  const usage = { ...Config.DEFAULT_USAGE_CONFIG, ...global?.usage, ...project?.usage };
  const image = { ...Config.DEFAULT_IMAGE_CONFIG, ...global?.image, ...project?.image };
  const refreshIntervalMs = Num.clamp(usage.refreshIntervalMs, { minimum: 15_000, maximum: 600_000 });
  const timeoutMs = Num.clamp(image.timeoutMs, { minimum: 30_000, maximum: 300_000 });
  const adjustments: ConfigDiagnostic[] = [];
  if (refreshIntervalMs !== usage.refreshIntervalMs)
    adjustments.push({ path: "usage.refreshIntervalMs", issue: "normalized", scope: sources.usage.refreshIntervalMs });
  if (timeoutMs !== image.timeoutMs) adjustments.push({ path: "image.timeoutMs", issue: "normalized", scope: sources.image.timeoutMs });
  return {
    ...metadata,
    sources,
    diagnostics: scopedDiagnostics(local?.diagnostics, shared?.diagnostics, adjustments),
    persistState: project?.persistState ?? global?.persistState ?? Config.DEFAULT_CONFIG.persistState,
    desiredActive: project?.desiredActive ?? global?.desiredActive ?? Config.DEFAULT_CONFIG.desiredActive,
    usage: { ...usage, refreshIntervalMs },
    compaction: { ...Config.DEFAULT_COMPACTION_CONFIG, ...global?.compaction, ...project?.compaction },
    image: { ...image, timeoutMs },
  };
}

const store = makeScopedConfigStore({
  error: OpenAIConfigError,
  label: "Better OpenAI",
  spanPrefix: "OpenAIConfig",
  projectConfigDirectory: CONFIG_DIR_NAME,
  basename: Config.CONFIG_BASENAME,
  decode: decodeConfig,
  defaultDocument: () => Config.DEFAULT_CONFIG,
  resolve: resolveConfigFiles,
});

export const { readRawConfig, resolveConfig } = store;
export const readConfig = (path: string) => store.readConfig(path).pipe(Effect.map((file) => file?.value));

type ConfigChange = Readonly<{ previous: Config.ResolvedConfig; config: Config.ResolvedConfig; reason: "load" | "setting" | "fast" }>;

interface ConfigConsumer {
  readonly commit: (change: ConfigChange) => Effect.Effect<void>;
  readonly settled?: (change: ConfigChange) => Effect.Effect<void>;
}

interface OpenAIConfigServiceOptions {
  readonly cwd: string;
  readonly projectTrusted?: boolean;
  readonly projection: MutableRef.MutableRef<Config.ResolvedConfig | undefined>;
  readonly canPublish?: () => boolean;
}

export class OpenAIConfigService extends Context.Service<OpenAIConfigService>()("pi-better-openai/config/store/OpenAIConfigService", {
  make: Effect.fnUntraced(function* (options: OpenAIConfigServiceOptions) {
    const provide = Effect.provideContext(yield* Effect.context<Path.Path | JsonDocumentStore>());
    const agentDir = yield* AgentDirectory;
    const load = resolveConfig(options.cwd, agentDir, options.projectTrusted === true);
    const initial = freezeSnapshot(yield* load);
    const state = yield* Ref.make(initial);
    let consumers: ReadonlyArray<ConfigConsumer> = [];
    const changes = yield* Semaphore.make(1);
    const publish = (config: Config.ResolvedConfig) => {
      if (options.canPublish?.() !== false) MutableRef.set(options.projection, config);
    };
    yield* Effect.sync(() => publish(initial));

    const modify = Effect.fn("OpenAIConfigService.modify")(
      function* (update: (document: JsonObject) => JsonObject, reason: "setting" | "fast", afterCommit: Effect.Effect<void> = Effect.void) {
        const fresh = yield* load;
        if (reason === "fast" && !fresh.persistState) return yield* Effect.uninterruptible(afterCommit);
        const previous = yield* Ref.get(state);
        const listeners = consumers;
        const install = (next: Config.ResolvedConfig) => {
          const change = { previous, config: freezeSnapshot(next), reason };
          return Effect.forEach(listeners, (consumer) => consumer.commit(change), { discard: true }).pipe(
            Effect.andThen(Ref.set(state, change.config)),
            Effect.andThen(Effect.sync(() => publish(change.config))),
            Effect.andThen(afterCommit),
          );
        };
        // Another session can disable persistence while this command waits for the writer lock.
        const config = yield* commitPreferredScope(store, fresh, update, install, reason === "fast" ? { shouldWrite: (latest) => latest.persistState } : {});
        if (reason === "fast" && !config.persistState) return yield* Effect.uninterruptible(afterCommit);
        return { change: { previous, config, reason }, listeners };
      },
      (effect) => changes.withPermit(effect),
    );

    return {
      get: Ref.get(state),
      readConfigDocument: provide(Ref.get(state).pipe(Effect.flatMap((config) => readRawConfig(config.configPath)))),
      observe: Effect.fnUntraced(function* (consumer: ConfigConsumer) {
        // The same permit protects registration, snapshots for notification, and removal.
        const remove = Effect.sync(() => {
          consumers = consumers.filter((entry) => entry !== consumer);
        });
        yield* Effect.addFinalizer(() => (consumers.includes(consumer) ? changes.withPermit(remove) : Effect.void));
        yield* changes.withPermit(
          Effect.gen(function* () {
            const config = yield* Ref.get(state);
            yield* consumer.commit({ previous: config, config, reason: "load" });
            consumers = [...consumers, consumer];
          }),
        );
      }),
      updateSetting: Effect.fnUntraced(function* (id: string, value: string) {
        const update = yield* prepareSettingUpdate(id, value);
        const result = yield* modify(update, "setting");
        if (result) for (const listener of result.listeners) yield* listener.settled?.(result.change) ?? Effect.void;
      }, provide),
      persistFast: (desiredActive: OpenAIFastMode, afterCommit: Effect.Effect<void>) =>
        provide(Effect.asVoid(modify((raw) => ({ ...raw, desiredActive }), "fast", afterCommit))),
    };
  }),
}) {
  static layer(options: OpenAIConfigServiceOptions) {
    return Layer.effect(this, this.make(options));
  }
}
