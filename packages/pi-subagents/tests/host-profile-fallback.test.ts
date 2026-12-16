import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { extensionApiFixture, extensionContextFixture, modelFixture } from "pi-cosmic-core/testing";
import { SubagentBackendRegistry } from "../src/backend/service.ts";
import { resolveProfileStart } from "../src/boundary/host-profile-resolution.ts";
import { SubagentProfileService } from "../src/profiles/service.ts";
import { declaredCandidate } from "./fixtures/profiles.ts";
import { inertDriver } from "./run/fixtures/run-context.ts";
import { profileServiceFor } from "./tools/fixtures/tool-harness.ts";

const models = ["unauthenticated", "parent", "other", "small"].map((id) => modelFixture({ provider: "pi", id, contextWindow: id === "small" ? 100 : 1000 }));
const ctx = extensionContextFixture({
  modelRegistry: {
    getAvailable: () => models,
    find: (_, id) => models.find((model) => model.id === id),
    hasConfiguredAuth: (model) => model.id !== "unauthenticated",
    getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
  },
});
const pi = extensionApiFixture({ getActiveTools: () => ["read"] });
const candidate = (id: string, context = "auto") => declaredCandidate(`pi/${id}`, { context, effort: "default" });
const start = (planner: ReturnType<typeof candidate>[]) =>
  resolveProfileStart(pi, { profile: "planner", task: "Plan" }, ctx, {
    cwd: "/project",
    projectTrusted: true,
    parentContext: { sessionId: "parent", sessionFile: "/parent.jsonl", leafId: "leaf", model: "pi/parent", effort: "high", contextTokens: 500 },
  }).pipe(
    Effect.provideService(SubagentProfileService, profileServiceFor({ profiles: { planner } })),
    Effect.provideService(SubagentBackendRegistry, inertDriver),
  );

const failStartup = Effect.fn(function* (request: Effect.Success<ReturnType<typeof start>>) {
  const { selection, routeFallback, model, effort } = request;
  assert.isDefined(selection);
  assert.isDefined(routeFallback);
  return yield* routeFallback({
    selection,
    failed: { candidateIndex: selection.candidateIndex, candidate: { model, effort }, code: "startup_failed", reason: "Startup failed." },
  });
});

describe("automatic startup fallback", () => {
  it.effect("pins the first ready fork across models, skipping conflicts and windows that cannot fit", () =>
    Effect.gen(function* () {
      const request = yield* start([candidate("unauthenticated"), candidate("parent"), candidate("other", "fresh"), candidate("small"), candidate("other")]);
      expect(request.context).toBe("fork");
      const fallback = yield* failStartup(request);
      expect(fallback.next).toMatchObject({ model: "pi/other", context: "fork" });
      expect(fallback.skippedCandidates).toMatchObject([
        { candidateIndex: 0, code: "pi_model_unauthenticated" },
        { candidateIndex: 1, code: "startup_failed" },
        { candidateIndex: 2, code: "fallback_context_conflict" },
        { candidateIndex: 3, code: "fork_context_too_large" },
      ]);
    }),
  );

  it.effect("keeps an automatic fresh start fresh on returning to the parent model", () =>
    Effect.gen(function* () {
      const request = yield* start([candidate("other"), candidate("parent", "fork"), candidate("parent")]);
      expect(request.context).toBe("fresh");
      const fallback = yield* failStartup(request);
      expect(fallback.next).toMatchObject({ context: "fresh", selection: { candidateIndex: 2 } });
    }),
  );

  it.effect("preserves per-candidate fallback choices when the first mode was explicit", () =>
    Effect.gen(function* () {
      const request = yield* start([candidate("other", "fresh"), candidate("parent")]);
      expect((yield* failStartup(request)).next?.context).toBe("fork");
    }),
  );
});
