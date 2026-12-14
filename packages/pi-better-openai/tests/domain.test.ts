import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { capturedTelemetrySnapshot, makeCapturedLogger, makeInMemoryDocuments, provideBuiltLayer } from "pi-cosmic-core/testing";
import { getCodexCredentials } from "../src/auth/codex-auth.ts";
import { prepareSettingUpdate } from "../src/config/options.ts";
import { readConfig, resolveConfig } from "../src/config/store.ts";
import { serializedSnapshot, testContext } from "./helpers.ts";

const jwt = (accountId: string) => {
  const body = Buffer.from(`{"https://api.openai.com/auth":{"chatgpt_account_id":"${accountId}"}}`).toString("base64url");
  return `header.${body}.signature`;
};

const applySetting = (id: string, value: string) => prepareSettingUpdate(id, value).pipe(Effect.map((update) => update({})));

describe("OpenAI configuration and credentials", () => {
  it.effect("decodes fields independently and merges project over global", () => {
    const store = makeInMemoryDocuments({
      "/agent/extensions/pi-better-openai.json": {
        usage: { refreshIntervalMs: 30_000, showResetTimes: false },
        image: { defaultSave: "global", timeoutMs: 40_000 },
      },
      "/project/.pi/extensions/pi-better-openai.json": {
        usage: { showOnlyOnSubscriptionModels: false, refreshIntervalMs: "bad" },
        image: { outputFormat: "webp", defaultSave: "invalid" },
      },
    });
    return Effect.gen(function* () {
      const cfg = yield* resolveConfig("/project", "/agent", true);
      expect(cfg.usage).toMatchObject({ showOnlyOnSubscriptionModels: false, refreshIntervalMs: 30_000, showResetTimes: false });
      expect(cfg.image).toMatchObject({ defaultSave: "global", outputFormat: "webp", timeoutMs: 40_000 });
      expect(cfg.sources).toMatchObject({
        usage: { refreshIntervalMs: "global", showOnlyOnSubscriptionModels: "project" },
        image: { defaultSave: "global", outputFormat: "project", enabled: "default" },
      });
      expect(cfg.diagnostics).toEqual([
        { scope: "project", path: "usage.refreshIntervalMs", issue: "invalid" },
        { scope: "project", path: "image.defaultSave", issue: "invalid" },
      ]);
      const parsed = yield* readConfig("/project/.pi/extensions/pi-better-openai.json");
      expect(parsed?.usage?.showOnlyOnSubscriptionModels).toBe(false);
      expect(parsed?.usage?.refreshIntervalMs).toBeUndefined();
    }).pipe(provideBuiltLayer(Layer.merge(store.layer, Path.layer)));
  });

  it.effect("reports malformed sections once and logs only declared paths without raw values", () => {
    const logger = makeCapturedLogger();
    const store = makeInMemoryDocuments({
      "/agent/extensions/pi-better-openai.json": {
        image: { timeoutMs: 1, defaultModel: "  private-model  " },
        compaction: "private-value",
        "private-key": true,
      },
      "/project/.pi/extensions/pi-better-openai.json": { desiredActive: "private-mode" },
    });
    return Effect.gen(function* () {
      const cfg = yield* resolveConfig("/project", "/agent", false);
      expect(cfg.image.timeoutMs).toBe(30_000);
      expect(cfg.diagnostics).toEqual([
        { scope: "global", path: "compaction", issue: "invalid" },
        { scope: "global", path: "image.defaultModel", issue: "normalized" },
        { scope: "global", path: "image.timeoutMs", issue: "normalized" },
      ]);
      const logged = capturedTelemetrySnapshot(logger);
      expect(logged).toContain("global.image.timeoutMs");
      expect(logged).not.toMatch(/private-|desiredActive|\/agent\//);
    }).pipe(provideBuiltLayer(Layer.mergeAll(store.layer, Path.layer, logger.layer)));
  });

  it.effect("accepts on/off and readable durations as setting values", () =>
    Effect.gen(function* () {
      expect(yield* applySetting("image.enabled", "off")).toEqual({ image: { enabled: false } });
      expect(yield* applySetting("image.enabled", "True")).toEqual({ image: { enabled: true } });
      expect(yield* applySetting("usage.refreshIntervalMs", "1m 30s")).toEqual({ usage: { refreshIntervalMs: 90_000 } });
      expect(yield* applySetting("image.timeoutMs", "120000")).toEqual({ image: { timeoutMs: 120_000 } });
      for (const [id, value] of [
        ["image.enabled", "maybe"],
        ["usage.refreshIntervalMs", "soon"],
      ] as const)
        expect(yield* Effect.flip(applySetting(id, value))).toMatchObject({ id });
    }),
  );

  it.effect("fails a rejected registry lookup with a fixed, sanitized message", () =>
    Effect.gen(function* () {
      const rejection = new Error("refresh failed for codex-secret-token: error_description");
      const failure = yield* getCodexCredentials(testContext({ token: rejection })).pipe(Effect.flip);
      expect(failure).toMatchObject({ operation: "registry", message: "Unable to read openai-codex credentials." });
      expect(serializedSnapshot(failure)).not.toMatch(/codex-secret-token|error_description/);
    }),
  );

  it.effect("parses lossy registry keys into redacted credentials", () => {
    const rawJwt = jwt("acct_jwt");
    const payload = JSON.stringify({ access: "private-registry-token", accountId: "acct_registry" });
    return Effect.gen(function* () {
      const fromJwt = yield* getCodexCredentials(testContext({ token: ` ${rawJwt}\n` }));
      expect(fromJwt?.accountId).toBe("acct_jwt");
      expect(fromJwt && Redacted.value(fromJwt.accessToken)).toBe(rawJwt);

      const fromPayload = yield* getCodexCredentials(testContext({ token: payload }));
      expect(fromPayload?.accountId).toBe("acct_registry");
      expect(fromPayload && Redacted.value(fromPayload.accessToken)).toBe("private-registry-token");

      for (const malformed of ["{malformed-registry", "malformed-jwt", "   "]) {
        const failure = yield* getCodexCredentials(testContext({ token: malformed })).pipe(Effect.flip);
        expect(failure.operation).toBe("registry-decode");
      }
      const serialized = serializedSnapshot([fromJwt, fromPayload]);
      expect(serialized).not.toContain(rawJwt);
      expect(serialized).not.toContain("private-registry-token");
    });
  });
});
