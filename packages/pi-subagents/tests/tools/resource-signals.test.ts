import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { formatElapsed, formatTokens } from "pi-cosmic-core/display";
import { extensionApiFixture, yieldUntil } from "pi-cosmic-core/testing";
import {
  completionBlock,
  type SubagentCompletionNotification,
} from "../../src/boundary/host-notifier.ts";
import { SUBAGENT_ROOT_RUN_ID, type SubagentRunView } from "../../src/run/model.ts";
import { executeSubagentActionEffect } from "../../src/tools/execute.ts";
import { awaitResultText } from "../../src/tools/execute-await.ts";
import { formatRunBlock } from "../../src/tools/run-block.ts";
import { localServiceFixture, request, withService } from "../run/fixtures/service-harness.ts";
import { subagentServiceDouble } from "./fixtures/subagent-service-double.ts";
import {
  context,
  profileServiceFor,
  provideToolServices,
  resultText,
  view,
} from "./fixtures/tool-harness.ts";

const STARTED_AT = 1_000_000;
const SIX_MINUTES = 6 * 60_000;
const usage = { input: 40_000, output: 1_000, cacheRead: 0, cacheWrite: 0, totalTokens: 41_000 };

const awaited = (run: SubagentRunView, now: number) =>
  awaitResultText("Await finished.", [{ run }], [], now);

describe("resource signals in model-facing run blocks", () => {
  it("shows a running run's time so far and its usage", () => {
    const text = awaited(
      view({ state: "running", startedAt: STARTED_AT, usage }),
      STARTED_AT + SIX_MINUTES,
    );
    expect(text).toContain(`running ${formatElapsed(SIX_MINUTES)}`);
    expect(text).toContain(`${formatTokens(41_000)} tokens`);
  });

  it("measures an active run that isn't running to the same clock", () => {
    const text = awaited(
      view({ state: "waiting_for_parent", startedAt: STARTED_AT, usage }),
      STARTED_AT + SIX_MINUTES,
    );
    expect(text).toContain(formatElapsed(SIX_MINUTES));
  });

  it("shows a finished run's whole run time, not the time since it ended", () => {
    const text = awaited(
      view({ state: "completed", startedAt: STARTED_AT, endedAt: STARTED_AT + SIX_MINUTES }),
      STARTED_AT + 3 * SIX_MINUTES,
    );
    expect(text).toContain(formatElapsed(SIX_MINUTES));
    expect(text).not.toContain(formatElapsed(3 * SIX_MINUTES));
    expect(text).not.toContain("running");
  });

  it("shows a completion notice's run time and usage", () => {
    const notification: SubagentCompletionNotification = {
      id: "agent-1",
      name: "auth-review",
      generation: 1,
      outcome: "completed",
      finalText: "Done.",
      duration: SIX_MINUTES,
      usage,
    };
    const block = formatRunBlock(completionBlock(notification));
    expect(block).toContain(formatElapsed(SIX_MINUTES));
    expect(block).toContain(`${formatTokens(41_000)} tokens`);
  });

  it.effect("records a settled run's run time and usage on its completion", () => {
    const { fake, projections, notifications, layer } = localServiceFixture();
    return withService(layer, function* (service) {
      yield* service.start(request({ name: "timed" }));
      yield* TestClock.adjust(SIX_MINUTES);
      fake.controls[0]?.offer({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Done." }],
          usage: { input: 41_000, totalTokens: 41_000 },
        },
      });
      fake.controls[0]?.offer({ type: "agent_settled" });
      yield* yieldUntil(() => projections.at(-1)?.runs[0]?.state === "completed");
      // Root completion delivery runs on the clock; the run time was fixed at settlement.
      yield* TestClock.adjust("100 millis");
      yield* yieldUntil(() => notifications.length > 0);
      expect(notifications[0]).toMatchObject({
        type: "completed",
        runs: [{ duration: SIX_MINUTES, usage: { totalTokens: 41_000 } }],
      });
    });
  });
});

describe("slot use in start results", () => {
  it.effect("reports the caller's and the tree's slots under the configured limits", () =>
    Effect.gen(function* () {
      const asked: Array<readonly [string, number, number | undefined]> = [];
      const service = subagentServiceDouble({
        start: () => Effect.succeed(view({ id: "agent-1" })),
        capacityUse: (parentRunId, nesting) =>
          Effect.sync(() => {
            asked.push([parentRunId, nesting.maxDirectChildren, nesting.maxActiveRuns]);
            return {
              direct: { used: 4, limit: nesting.maxDirectChildren },
              tree: { used: 6, limit: nesting.maxActiveRuns ?? 0 },
            };
          }),
      });
      const result = yield* executeSubagentActionEffect(
        extensionApiFixture({ getActiveTools: () => ["read"] }),
        { cwd: "/project", projectTrusted: true },
        {
          tool: "agent_start",
          args: { agents: [{ profile: "explorer", task: "Map the entry points" }] },
        },
        undefined,
        context,
      ).pipe(
        provideToolServices(service, {
          profiles: profileServiceFor({
            nesting: { maxDirectChildren: 5, maxDepth: 3, maxActiveRuns: 9 },
          }),
        }),
        Effect.orDie,
      );
      expect(asked).toEqual([[SUBAGENT_ROOT_RUN_ID, 5, 9]]);
      const text = resultText(result);
      expect(text).toContain("4/5");
      expect(text).toContain("6/9");
    }),
  );

  it.effect("counts the slots a parent's children and the whole tree hold", () => {
    const { layer } = localServiceFixture();
    return withService(layer, function* (service) {
      yield* service.start(request({ name: "first" }));
      yield* service.start(request({ name: "second" }));
      const nesting = { maxDirectChildren: 5, maxDepth: 3, maxActiveRuns: 9 };
      expect(yield* service.capacityUse(SUBAGENT_ROOT_RUN_ID, nesting)).toEqual({
        direct: { used: 2, limit: 5 },
        tree: { used: 2, limit: 9 },
      });
      expect(yield* service.capacityUse("agent-unknown", nesting)).toMatchObject({
        direct: { used: 0 },
        tree: { used: 2 },
      });
    });
  });
});
