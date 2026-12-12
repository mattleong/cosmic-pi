import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { makeSynchronousIngress } from "pi-cosmic-core/coordination/synchronous-ingress";
import type { ResolvedConfig } from "../config/schema.ts";
import { supportsFastModel, type OpenAIFastMode } from "./models.ts";
import { initialFastSnapshot, type FastSnapshot } from "./controller.ts";
import { OpenAIConfigService } from "../config/store.ts";

interface FastInjectionEvent {
  readonly model: string;
  readonly tier: string;
}

export type FastInjectionIngress = (event: FastInjectionEvent) => void;

const desire =
  (ctx: ExtensionContext, desiredActive: OpenAIFastMode) =>
  (current: FastSnapshot): FastSnapshot => ({ ...current, desiredActive, active: supportsFastModel(ctx.model?.provider, ctx.model?.id, desiredActive) });

interface FastModeServiceOptions {
  readonly projection: MutableRef.MutableRef<FastSnapshot>;
  readonly canPublish?: () => boolean;
}

export class FastModeService extends Context.Service<FastModeService>()("pi-better-openai/fast/service/FastModeService", {
  make: Effect.fn("FastModeService.make")(function* (options: FastModeServiceOptions) {
    const configStore = yield* OpenAIConfigService;
    const initialState = initialFastSnapshot();
    const state = yield* Ref.make(initialState);
    const transitions = yield* Semaphore.make(1);
    const publish = (snapshot: FastSnapshot) => {
      if (options.canPublish?.() !== false) MutableRef.set(options.projection, snapshot);
    };
    yield* Effect.sync(() => publish(initialState));
    const commit = (snapshot: FastSnapshot) => Effect.uninterruptible(Effect.sync(() => publish(snapshot)).pipe(Effect.andThen(Ref.set(state, snapshot))));
    const persist = (snapshot: FastSnapshot) => configStore.persistFast(snapshot.desiredActive, commit(snapshot));
    const transition = Effect.fnUntraced(
      function* <E = never>(update: (current: FastSnapshot) => FastSnapshot, install: (next: FastSnapshot) => Effect.Effect<void, E> = commit) {
        yield* install(freezeSnapshot(update(yield* Ref.get(state))));
      },
      (effect) => transitions.withPermit(effect),
    );
    const ingress = yield* makeSynchronousIngress({
      capacity: 16,
      overflow: "coalesce-latest",
      handle: (event: FastInjectionEvent) => transition((current) => ({ ...current, lastInjectedModel: event.model, lastInjectedTier: event.tier })),
    }).pipe(Effect.orDie);
    return {
      recordInjection: (event: FastInjectionEvent): void => {
        ingress.offer(event);
      },
      followProfile: (ctx: ExtensionContext, mode: OpenAIFastMode) => transition(desire(ctx, mode)),
      initialize: (ctx: ExtensionContext, config: Pick<ResolvedConfig, "persistState" | "desiredActive">, flagActive: OpenAIFastMode) => {
        const persisted = config.persistState && config.desiredActive;
        return transition(desire(ctx, flagActive || persisted), flagActive && flagActive !== persisted ? persist : commit);
      },
      toggle: (ctx: ExtensionContext, mode: Exclude<OpenAIFastMode, false>) =>
        transition((current) => desire(ctx, current.desiredActive === mode ? false : mode)(current), persist),
      setDesired: (ctx: ExtensionContext, desiredActive: OpenAIFastMode) => transition(desire(ctx, desiredActive), persist),
      modelChanged: (ctx: ExtensionContext) => transition((current) => desire(ctx, current.desiredActive)(current)),
    };
  }),
}) {
  static layer(options: FastModeServiceOptions) {
    return Layer.effect(this, this.make(options));
  }
}
