import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Path from "effect/Path";
import { AgentDirectory } from "pi-cosmic-core";
import {
  deferredPromise,
  makeInMemoryDocuments,
  provideBuiltLayer,
  yieldUntil,
} from "pi-cosmic-core/testing";
import { vi } from "vitest";
import type { ResolvedConfig } from "../src/config/schema.ts";
import { OpenAIConfigService } from "../src/config/store.ts";
import { OpenAIUsageService } from "../src/usage/controller.ts";
import { usageProjectionRef } from "../src/usage/projection.ts";
import { testContext, unusedHttpLayer } from "./helpers.ts";

const fixture = (context = testContext(), isUsageVisible = () => true) => {
  let changes = 0;
  const projection = usageProjectionRef();
  const platform = Layer.mergeAll(
    makeInMemoryDocuments().layer,
    Path.layer,
    AgentDirectory.layer("/agent"),
    unusedHttpLayer,
  );
  const config = OpenAIConfigService.layer({
    cwd: "/project",
    projection: MutableRef.make<ResolvedConfig | undefined>(undefined),
  });
  const layer = OpenAIUsageService.layer({
    context: MutableRef.make(context),
    projection,
    onChange: () => void changes++,
    startPolling: false,
    isUsageVisible,
  }).pipe(Layer.provideMerge(config), Layer.provide(platform));
  return { layer, projection, changes: () => changes };
};

it.effect("only changed usage settings invalidate and refetch usage", () => {
  const context = testContext();
  const credentials = deferredPromise<undefined>();
  const lookup = vi
    .spyOn(context.modelRegistry, "getProviderAuth")
    .mockReturnValue(credentials.promise);
  const { layer, projection } = fixture(context);
  return Effect.gen(function* () {
    const usage = yield* OpenAIUsageService;
    const config = yield* OpenAIConfigService;
    const pending = yield* usage.refresh({ force: true }).pipe(Effect.forkScoped);
    yield* yieldUntil(() => lookup.mock.calls.length > 0);

    const edit = yield* config.updateSetting("image.enabled", "off").pipe(Effect.forkScoped);
    yield* yieldUntil(() => MutableRef.get(projection).config?.image.enabled === false);
    credentials.resolve(undefined);
    yield* Fiber.join(pending);
    yield* Fiber.join(edit);
    expect(MutableRef.get(projection).error).toBeDefined();
    expect(lookup).toHaveBeenCalledOnce();

    yield* config.updateSetting("usage.refreshIntervalMs", "1m");
    expect(MutableRef.get(projection).error).toBeDefined();
    expect(lookup).toHaveBeenCalledOnce();

    yield* config.updateSetting("usage.refreshIntervalMs", "30s");
    expect(MutableRef.get(projection).config?.usage.refreshIntervalMs).toBe(30_000);
    expect(lookup).toHaveBeenCalledTimes(2);
  }).pipe(provideBuiltLayer(layer));
});

it.effect("refetches or clears usage only when its Cosmic UI visibility changes", () => {
  let visible = true;
  const { layer, projection, changes } = fixture(testContext(), () => visible);
  return Effect.gen(function* () {
    const usage = yield* OpenAIUsageService;
    const settled = changes();
    yield* usage.visibilityChanged();
    expect(changes()).toBe(settled);

    visible = false;
    yield* usage.visibilityChanged();
    expect(MutableRef.get(projection)).toMatchObject({ eligible: false, snapshot: undefined });
    const hidden = changes();
    expect(hidden).toBeGreaterThan(settled);
    yield* usage.visibilityChanged();
    expect(changes()).toBe(hidden);

    // Visible again, the refresh runs at once and reports the missing sign-in.
    visible = true;
    yield* usage.visibilityChanged();
    expect(MutableRef.get(projection).eligible).toBe(true);
    expect(MutableRef.get(projection).error).toBeDefined();
  }).pipe(provideBuiltLayer(layer));
});
