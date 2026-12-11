import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { extensionApiFixture, extensionContextFixture, yieldUntil } from "pi-cosmic-core/testing";
import {
  restoreSessionUsage,
  SUBAGENT_USAGE_KIND,
  sessionUsageRecorder,
} from "../src/boundary/host-session-usage.ts";
import { emptyUsage, type SubagentUsage } from "../src/run/model.ts";
import type { SessionUsageCharge } from "../src/run/session-usage.ts";
import {
  fakeEventBackendLayer,
  eventBackendRequest,
  eventBackendServiceFixture,
  withService,
} from "./run/fixtures/service-harness.ts";
import * as Arr from "effect/Array";

const charge = (cost: number): SubagentUsage => ({
  ...emptyUsage(),
  input: 10,
  totalTokens: 10,
  cost,
});

const hostSession = () => {
  const sessionManager = SessionManager.inMemory(process.cwd());
  const ctx = extensionContextFixture({ sessionManager });
  const pi = extensionApiFixture({
    appendUsage: ({ kind, provider, model, usage, note }) =>
      void sessionManager.appendUsage(kind, provider, model, usage, note),
  });
  return { sessionManager, ctx, pi };
};

const usageEntries = (sessionManager: SessionManager) =>
  Arr.filter(sessionManager.getEntries(), (entry) => entry.type === "usage");

describe("session subagent usage", () => {
  it.effect("records settled and shutdown usage in the session, then restores it", () =>
    Effect.gen(function* () {
      const host = hostSession();
      const recorded: SessionUsageCharge[] = [];
      const record = sessionUsageRecorder(host.pi, host.ctx);
      const first = eventBackendServiceFixture(fakeEventBackendLayer(), {
        recordSessionUsage: (usageCharge) => {
          recorded.push(usageCharge);
          record(usageCharge);
        },
      });
      yield* withService(first.layer, function* (service) {
        yield* service.start(eventBackendRequest({ profile: "explorer" }));
        const control = first.backend.controls[0]!;
        control.offer({ type: "usage", usage: charge(0.25) });
        yield* yieldUntil(() => first.projections.at(-1)?.runs[0]?.usage.cost === 0.25, 200);
        expect(recorded).toEqual([]);
        control.complete("Done");
        yield* yieldUntil(() => recorded.length === 1, 200);

        yield* service.start(eventBackendRequest());
        first.backend.controls[1]!.offer({ type: "usage", usage: charge(0.5) });
        yield* yieldUntil(() => first.projections.at(-1)?.sessionUsage?.cost === 0.75, 200);
        expect(recorded).toHaveLength(1);
      });
      expect(Arr.map(recorded, (usageCharge) => usageCharge.usage.cost)).toEqual([0.25, 0.5]);
      expect(usageEntries(host.sessionManager)).toMatchObject([
        {
          kind: SUBAGENT_USAGE_KIND,
          provider: "fake",
          model: "event-backend",
          note: "explorer",
          usage: { input: 10, cost: { total: 0.25 } },
        },
        { provider: "fake", model: "event-backend", usage: { cost: { total: 0.5 } } },
      ]);

      const second = eventBackendServiceFixture(fakeEventBackendLayer(), {
        restoredSessionUsage: restoreSessionUsage(host.ctx),
      });
      yield* withService(second.layer, function* (service) {
        expect((yield* service.projection).sessionUsage?.cost).toBe(0.75);
      });
    }),
  );

  it.effect("charges usage to the model the run was using when the child reported it", () =>
    Effect.gen(function* () {
      const recorded: SessionUsageCharge[] = [];
      const fixture = eventBackendServiceFixture(fakeEventBackendLayer(), {
        recordSessionUsage: (usageCharge) => void recorded.push(usageCharge),
      });
      yield* withService(fixture.layer, function* (service) {
        yield* service.start(eventBackendRequest());
        const control = fixture.backend.controls[0]!;
        control.offer({ type: "usage", usage: charge(0.25) });
        const assignmentEpoch = control.assignmentEpochs.at(-1) ?? 0;
        control.offer({ type: "assistant_message", assignmentEpoch, model: "other/switched" });
        control.offer({ type: "usage", usage: charge(0.5) });
        yield* yieldUntil(() => fixture.projections.at(-1)?.runs[0]?.usage.cost === 0.75, 200);
        control.complete("Done");
        yield* yieldUntil(() => recorded.length === 2, 200);
      });
      expect(Arr.map(recorded, ({ model, usage }) => ({ model, cost: usage.cost }))).toEqual([
        { model: "fake/event-backend", cost: 0.25 },
        { model: "other/switched", cost: 0.5 },
      ]);
    }),
  );

  it("restores subagent usage from every branch of the session, skipping other usage", () => {
    const { sessionManager, ctx, pi } = hostSession();
    const record = sessionUsageRecorder(pi, ctx);
    const root = sessionManager.appendCustomEntry("marker", {});
    record({ model: "fake/model", usage: charge(0.5) });
    sessionManager.branch(root);
    record({ model: "fake/model", usage: charge(0.25) });
    sessionManager.appendUsage("cache_warm", "fake", "model", {
      ...charge(1),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
    });

    expect(restoreSessionUsage(ctx)).toMatchObject({ input: 20, totalTokens: 20, cost: 0.75 });
  });

  it("estimates cost components from the catalog and keeps the reported total", () => {
    const sessionManager = SessionManager.inMemory(process.cwd());
    const ctx = extensionContextFixture({
      sessionManager,
      modelRegistry: {
        find: (provider, id) =>
          provider === "fake" && id === "priced"
            ? {
                provider,
                id,
                name: id,
                api: "openai-completions",
                baseUrl: "",
                reasoning: false,
                input: ["text"],
                cost: { input: 2, output: 8, cacheRead: 1, cacheWrite: 4 },
                contextWindow: 1,
                maxTokens: 1,
              }
            : undefined,
      },
    });
    const pi = extensionApiFixture({
      appendUsage: ({ kind, provider, model, usage, note }) =>
        void sessionManager.appendUsage(kind, provider, model, usage, note),
    });
    sessionUsageRecorder(
      pi,
      ctx,
    )({
      model: "fake/priced",
      usage: {
        input: 1_000_000,
        output: 500_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1_500_000,
        cost: 5.5,
      },
    });

    expect(usageEntries(sessionManager)[0]).toMatchObject({
      usage: { cost: { input: 2, output: 4, cacheRead: 0, cacheWrite: 0, total: 5.5 } },
    });
  });

  it("drops usage recorded after the session was replaced", () => {
    const { sessionManager, ctx, pi } = hostSession();
    const record = sessionUsageRecorder(pi, ctx);
    sessionManager.newSession();
    record({ model: "fake/model", usage: charge(0.5) });

    expect(restoreSessionUsage(ctx)).toEqual(emptyUsage());
  });
});
