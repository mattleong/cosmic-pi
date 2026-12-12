import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { JsonHttpClient, JsonHttpResponse } from "pi-cosmic-core/platform/json-http";
import { AgentDirectory } from "pi-cosmic-core";
import { formatRelativeAge } from "pi-cosmic-core/display";
import {
  deferredPromise,
  makeInMemoryDocuments,
  provideBuiltLayer,
  yieldUntil,
} from "pi-cosmic-core/testing";
import { vi } from "vitest";
import type { ResolvedConfig } from "../src/config/schema.ts";
import { OpenAIConfigService } from "../src/config/store.ts";
import { openAIUsageFooterPrimitive, openAIUsageStatusText } from "../src/ui/primitives.ts";
import { OpenAIUsageService } from "../src/usage/controller.ts";
import { formatUsageSnapshot } from "../src/usage/format.ts";
import { usageProjectionRef } from "../src/usage/projection.ts";
import { serializedSnapshot, testContext, testModel, unusedHttpLayer } from "./helpers.ts";

const fixture = (context = testContext(), isUsageVisible = () => true, http = unusedHttpLayer) => {
  let changes = 0;
  const projection = usageProjectionRef();
  const platform = Layer.mergeAll(
    makeInMemoryDocuments().layer,
    Path.layer,
    AgentDirectory.layer("/agent"),
    http,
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

it.effect("only changed refresh settings invalidate and refetch usage", () => {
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
    const display = yield* config
      .updateSetting("usage.showResetTimes", "off")
      .pipe(Effect.forkScoped);
    yield* yieldUntil(() => MutableRef.get(projection).config?.usage.showResetTimes === false);
    credentials.resolve(undefined);
    yield* Fiber.join(pending);
    yield* Fiber.join(edit);
    yield* Fiber.join(display);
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

const usageFixture = () => {
  let status = 200;
  let visible = true;
  let model = testModel();
  const context = testContext({
    model: () => model,
    token: serializedSnapshot({ access: "test", accountId: "first" }),
  });
  const lookup = vi.spyOn(context.modelRegistry, "getProviderAuth");
  const notify = vi.spyOn(context.ui, "notify");
  const http = Layer.succeed(
    JsonHttpClient,
    JsonHttpClient.of({
      request: ({ responseSchema }) =>
        status === 200
          ? Schema.decodeEffect(responseSchema)({
              rate_limit: { primary_window: { used_percent: 30, reset_after_seconds: 3600 } },
            }).pipe(
              Effect.orDie,
              Effect.map((body) => JsonHttpResponse.Accepted({ status, body })),
            )
          : Effect.succeed(JsonHttpResponse.Rejected({ status })),
      requestJson: () => Effect.die("unexpected HTTP"),
    }),
  );
  const { layer, projection } = fixture(context, () => visible, http);
  return {
    layer,
    projection,
    context,
    lookup,
    notify,
    read: () => MutableRef.get(projection),
    respond: (next: number) => {
      status = next;
    },
    visibility: (next: boolean) => {
      visible = next;
    },
    select: (next: typeof model) => {
      model = next;
    },
  };
};

it.effect(
  "reset-time preferences reformat a reading locally without altering freshness or polling",
  () => {
    const h = usageFixture();
    return Effect.gen(function* () {
      const usage = yield* OpenAIUsageService;
      const config = yield* OpenAIConfigService;
      yield* usage.refresh();
      const initial = h.read();
      expect.assert(initial.snapshot);
      yield* TestClock.adjust("30 seconds");
      yield* config.updateSetting("usage.showResetTimes", "off");
      const hidden = yield* config.get;
      expect(h.read().statusLine).toBe(formatUsageSnapshot(initial.snapshot, hidden.usage, 30_000));
      expect(h.read().statusLine).not.toBe(initial.statusLine);
      yield* config.updateSetting("usage.showResetTimes", "on");
      const cfg = yield* config.get;
      expect(h.read()).toMatchObject({
        snapshot: initial.snapshot,
        statusLine: formatUsageSnapshot(initial.snapshot, cfg.usage, 30_000),
        lastFetchAt: initial.lastFetchAt,
        updatedAt: initial.updatedAt,
      });
      yield* usage.refresh();
      expect(h.lookup).toHaveBeenCalledOnce();
    }).pipe(provideBuiltLayer(h.layer));
  },
);

it.effect("transient failures mark both surfaces stale, warn on manual checks and recover", () => {
  const h = usageFixture();
  return Effect.gen(function* () {
    const usage = yield* OpenAIUsageService;
    const config = yield* OpenAIConfigService;
    let cfg = yield* config.get;
    yield* usage.refresh();
    const initial = h.read();
    expect(initial.snapshot).toBeDefined();
    const clock = yield* Clock.Clock;
    const label = () =>
      openAIUsageFooterPrimitive(h.context, cfg, h.projection, clock.currentTimeMillisUnsafe())
        ?.label;
    const status = () =>
      openAIUsageStatusText(h.context, cfg, h.projection, clock.currentTimeMillisUnsafe());
    const freshLabel = label();
    expect(status()).toBeDefined();

    yield* TestClock.adjust("1 minute");
    h.respond(503);
    yield* usage.refresh();
    expect(h.read()).toMatchObject({
      snapshot: initial.snapshot,
      updatedAt: initial.updatedAt,
      lastFetchAt: 60_000,
    });
    expect(h.read().error).toBeDefined();
    expect(label()).toMatch(/stale/i);
    expect(status()).toMatch(/stale/i);
    expect(label()).toContain(formatRelativeAge(60_000));
    expect(status()).toContain(formatRelativeAge(60_000));
    expect(h.notify).not.toHaveBeenCalled();

    yield* TestClock.adjust("2 minutes");
    // A footer repaint advances the age even before the next request.
    expect(label()).toContain(formatRelativeAge(180_000));
    expect(status()).toContain(formatRelativeAge(180_000));
    expect(h.lookup).toHaveBeenCalledTimes(2);
    h.respond(429);
    yield* usage.refresh({ notify: true });
    expect(h.notify).toHaveBeenCalledWith(h.read().statusText, "warning");
    expect(h.read().statusText).not.toBe(initial.statusText);
    yield* config.updateSetting("usage.showResetTimes", "off");
    cfg = yield* config.get;
    expect(label()).toMatch(/stale/i);
    expect(status()).toMatch(/stale/i);
    expect(label()).toContain(formatRelativeAge(180_000));
    expect(status()).toContain(formatRelativeAge(180_000));
    expect(h.lookup).toHaveBeenCalledTimes(3);

    h.respond(200);
    yield* usage.refresh({ force: true });
    expect(h.read().error).toBeUndefined();
    expect(h.read().updatedAt).toBe(180_000);
    expect(label()).toBe(freshLabel);
    expect(status()).not.toMatch(/stale/i);
  }).pipe(provideBuiltLayer(h.layer));
});

for (const change of [
  "token",
  "account",
  "missing",
  "lookup",
  "401",
  "403",
  "model",
  "context",
  "eligibility",
  "visibility",
]) {
  it.effect(
    `a failed refresh drops cached usage at an identity or access boundary: ${change}`,
    () => {
      const h = usageFixture();
      return Effect.gen(function* () {
        const usage = yield* OpenAIUsageService;
        yield* usage.refresh();
        expect(h.read().snapshot).toBeDefined();
        h.respond(503);
        if (change === "token" || change === "account") {
          const apiKey = serializedSnapshot({
            access: change === "token" ? "changed" : "test",
            accountId: change === "account" ? "second" : "first",
          });
          h.lookup.mockResolvedValue({ auth: { apiKey } });
        } else if (change === "missing") h.lookup.mockResolvedValue(undefined);
        else if (change === "lookup") h.lookup.mockRejectedValue(new Error("lookup failed"));
        else if (change === "401" || change === "403") h.respond(Number(change));
        else if (change === "model") h.select(testModel("new"));
        else if (change === "context") yield* usage.contextChanged();
        else if (change === "eligibility") {
          h.select(testModel("ineligible", "other"));
          yield* usage.refresh();
          h.select(testModel());
        } else {
          h.visibility(false);
          yield* usage.visibilityChanged();
          h.visibility(true);
          yield* usage.visibilityChanged();
        }
        yield* usage.refresh({ force: true });
        expect(h.read()).toMatchObject({
          snapshot: undefined,
          statusLine: undefined,
          updatedAt: undefined,
        });
      }).pipe(provideBuiltLayer(h.layer));
    },
  );
}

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
