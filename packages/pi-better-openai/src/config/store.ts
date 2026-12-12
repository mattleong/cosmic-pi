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
import { decodeTolerantFields } from "pi-cosmic-core/config/tolerant-fields";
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
const decodeRoot = decodeTolerantFields({
  persistState: Schema.Boolean,
  desiredActive: Schema.Union([Schema.Boolean, Schema.Literal("ultrafast")]),
  usage: section,
  compaction: section,
  image: section,
});
const decodeUsage = decodeTolerantFields({ refreshIntervalMs: Schema.Finite, showOnlyOnSubscriptionModels: Schema.Boolean, showResetTimes: Schema.Boolean });
const decodeCompaction = decodeTolerantFields({ enabled: Schema.Boolean });
const decodeImage = decodeTolerantFields({
  enabled: Schema.Boolean,
  defaultModel: Schema.Trim.check(Schema.isNonEmpty()),
  defaultSave: Config.ImageSaveModeSchema,
  outputFormat: Config.ImageOutputFormatSchema,
  timeoutMs: Schema.Finite,
});

function decodeConfig(value: JsonObject) {
  const raw = decodeRoot(value).value;
  const { persistState, desiredActive } = raw;
  const usage = decodeUsage(raw.usage).value;
  const compaction = decodeCompaction(raw.compaction).value;
  const image = decodeImage(raw.image).value;
  return {
    ...(persistState !== undefined && { persistState }),
    ...(desiredActive !== undefined && { desiredActive }),
    ...(!Rec.isEmptyRecord<string, unknown>(usage) && { usage }),
    ...(!Rec.isEmptyRecord<string, unknown>(compaction) && { compaction }),
    ...(!Rec.isEmptyRecord<string, unknown>(image) && { image }),
  };
}

function resolveConfigFiles(
  metadata: ScopedConfigMetadata,
  project: ReturnType<typeof decodeConfig> | undefined,
  global: ReturnType<typeof decodeConfig> | undefined,
): Config.ResolvedConfig {
  const usage = { ...Config.DEFAULT_USAGE_CONFIG, ...global?.usage, ...project?.usage };
  const image = { ...Config.DEFAULT_IMAGE_CONFIG, ...global?.image, ...project?.image };
  usage.refreshIntervalMs = Num.clamp(usage.refreshIntervalMs, { minimum: 15_000, maximum: 600_000 });
  image.timeoutMs = Num.clamp(image.timeoutMs, { minimum: 30_000, maximum: 300_000 });
  return {
    ...metadata,
    persistState: project?.persistState ?? global?.persistState ?? Config.DEFAULT_CONFIG.persistState,
    desiredActive: project?.desiredActive ?? global?.desiredActive ?? Config.DEFAULT_CONFIG.desiredActive,
    usage,
    compaction: { ...Config.DEFAULT_COMPACTION_CONFIG, ...global?.compaction, ...project?.compaction },
    image,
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

export const { readConfig, readRawConfig, resolveConfig } = store;

interface ConfigChange {
  readonly previous: Config.ResolvedConfig;
  readonly config: Config.ResolvedConfig;
  readonly reason: "load" | "setting" | "fast";
}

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
        const config = yield* commitPreferredScope(store, fresh, update, (next) => {
          const change = { previous, config: freezeSnapshot(next), reason };
          return Effect.forEach(listeners, (consumer) => consumer.commit(change), { discard: true }).pipe(
            Effect.andThen(Ref.set(state, change.config)),
            Effect.andThen(Effect.sync(() => publish(change.config))),
            Effect.uninterruptible,
            Effect.andThen(afterCommit),
          );
        });
        return { change: { previous, config, reason }, listeners };
      },
      (effect) => changes.withPermit(effect),
    );

    return {
      get: Ref.get(state),
      readConfigDocument: provide(Ref.get(state).pipe(Effect.flatMap((config) => readRawConfig(config.configPath)))),
      observe: Effect.fnUntraced(function* (consumer: ConfigConsumer) {
        // The same permit protects registration, snapshots for notification, and removal.
        yield* Effect.addFinalizer(() =>
          !consumers.includes(consumer)
            ? Effect.void
            : changes.withPermit(
                Effect.sync(() => {
                  consumers = consumers.filter((entry) => entry !== consumer);
                }),
              ),
        );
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
