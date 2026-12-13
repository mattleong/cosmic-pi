import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { yieldUntil } from "pi-cosmic-core/testing";
import { gatedReportArchive } from "./fixtures/run-context.ts";
import type { SubagentNotification } from "../../src/completions/protocol.ts";
import type { SubagentRunView } from "../../src/run/model.ts";
import type { SubagentServiceContract } from "../../src/run/service.ts";
import {
  askParent,
  fakeChildLayer,
  type FakeChildControl,
  localServiceFixture,
  request,
  reviewerContinuation,
  runView,
  withService,
  yieldTurns,
  reportsAtRoot,
} from "./fixtures/service-harness.ts";
import * as Arr from "effect/Array";

interface SavingReport {
  readonly gate: Effect.Success<typeof gatedReportArchive>;
  readonly service: SubagentServiceContract;
  readonly run: SubagentRunView;
  readonly control: FakeChildControl;
  readonly notifications: ReadonlyArray<SubagentNotification>;
}

/** Runs `body` while a run named `name` saves its report's file, until `gate.release`. */
const whileReportSaves = <E, R>(name: string, body: (saving: SavingReport) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const gate = yield* gatedReportArchive;
    const { fake, notifications, layer } = localServiceFixture({ archiveReport: gate.archive });
    return yield* withService(layer, function* (service) {
      const run = yield* service.start(request({ name }));
      const control = fake.controls[0]!;
      control.settle("Old report.");
      yield* Deferred.await(gate.entered);
      yield* body({ gate, service, run, control, notifications });
    });
  });

const expectOldReportKept = ({ gate, service, run }: SavingReport) =>
  Effect.gen(function* () {
    expect(yield* runView(service, run.id)).toMatchObject({ state: "completed", finalText: "Old report.", reportArchive: { path: "/archive/1.md" } });
    expect(gate.discarded).toEqual([]);
  });

describe("a launch whose child starts before acknowledging its prompt", () => {
  for (const scenario of ["pause", "question", "guidance", "resume"] as const)
    it.effect(`preserves a later ${scenario} when the prompt response arrives`, () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const { fake, layer, projections } = localServiceFixture(
          {},
          fakeChildLayer(Effect.void, { initialSendGates: [{ spawnIndex: 0, type: "prompt", gate }] }),
        );
        yield* withService(layer, function* (service) {
          const launch = yield* service.startSessionOwned(request()).pipe(Effect.forkScoped);
          yield* yieldUntil(() => fake.controls[0]?.sent("prompt") === true);
          const child = fake.controls[0]!;
          child.offer({ type: "agent_start" });
          yield* yieldUntil(() => projections.at(-1)?.runs[0]?.state === "running");
          const id = projections.at(-1)!.runs[0]!.id;
          if (scenario === "guidance") {
            const stats = child.commandTypes("get_session_stats").length;
            child.settle("Old report.");
            yield* yieldUntil(() => child.commandTypes("get_session_stats").length > stats);
            yield* yieldTurns(15);
            child.answerNextGuidance("started");
            yield* service.send(id, "Also check the lexer.");
            child.offer({ type: "agent_start" });
          } else if (scenario === "question") {
            yield* askParent(child, projections, "question");
          } else {
            yield* service.interrupt(id);
            if (scenario === "resume") {
              const original = child.commands.find((command) => command.type === "prompt")!;
              yield* service.resume(id, "Continue with the next task.");
              child.offer({ type: "response", id: original.id!, command: "prompt", success: false, error: "first prompt rejected" });
              yield* yieldTurns(15);
            }
          }
          yield* Deferred.succeed(gate, undefined);
          if (scenario === "resume") yield* Fiber.join(launch).pipe(Effect.flip);
          else yield* Fiber.join(launch);
          const latest = yield* runView(service, id);
          if (scenario === "pause") expect(latest.state).toBe("paused");
          else if (scenario === "question") expect(latest).toMatchObject({ state: "waiting_for_parent", question: { requestId: "question" } });
          else {
            expect(latest).toMatchObject({ state: "running", assignmentEpoch: scenario === "resume" ? 2 : 1 });
            expect(child.released()).toBe(0);
            child.settle("New report.");
            yield* yieldUntil(() => projections.at(-1)?.runs[0]?.state === "completed");
            expect((yield* runView(service, id)).finalText).toBe("New report.");
          }
        });
      }),
    );
});

describe("guidance that reaches a finishing local Pi child", () => {
  it.effect("starts a new child turn when guidance arrives while settlement is pending", () => {
    const { fake, projections, notifications, layer } = localServiceFixture();
    return withService(layer, function* (service) {
      const run = yield* service.start(request({ name: "late-guidance" }));
      const control = fake.controls[0]!;
      const stats = control.commandTypes("get_session_stats").length;
      const statsGate = yield* Deferred.make<void>();
      control.gateNextSend("get_session_stats", statsGate);
      control.settle("Old report.");
      yield* yieldUntil(() => control.commandTypes("get_session_stats").length > stats);

      control.answerNextGuidance("started");
      expect(yield* service.send(run.id, "Also check the lexer.")).toMatchObject({ run: { state: "running" } });
      expect(control.commands.at(-1)).toMatchObject({ type: "prompt", message: "Also check the lexer.", streamingBehavior: "steer" });
      yield* Deferred.succeed(statsGate, undefined);
      yield* yieldTurns(25);
      expect((yield* runView(service, run.id)).state).toBe("running");

      control.offer({ type: "agent_start" });
      control.settle("New report.");
      yield* yieldUntil(() => projections.at(-1)?.runs[0]?.state === "completed");
      yield* TestClock.adjust("100 millis");
      yield* yieldUntil(() => notifications.length === 1);
      expect(reportsAtRoot(notifications)).toEqual(["New report."]);
    });
  });

  it.effect("drops a settlement the guidance made stale after the run received it", () => {
    const { fake, projections, notifications, layer } = localServiceFixture();
    return withService(layer, function* (service) {
      const run = yield* service.start(request({ name: "restarted-child" }));
      const control = fake.controls[0]!;
      const steerGate = yield* Deferred.make<void>();
      control.gateNextSend("steer", steerGate);
      control.answerNextGuidance("started");
      const sending = yield* service.send(run.id, "Also check the lexer.").pipe(Effect.forkScoped({ startImmediately: true }));
      yield* yieldUntil(() => control.sent("steer"));

      const stats = control.commandTypes("get_session_stats").length;
      control.settle("Old report.");
      yield* yieldUntil(() => control.commandTypes("get_session_stats").length > stats);
      yield* yieldTurns(25);
      expect((yield* runView(service, run.id)).state).toBe("running");

      yield* Deferred.succeed(steerGate, undefined);
      expect(yield* Fiber.join(sending)).toMatchObject({ run: { state: "running" } });
      yield* yieldTurns(25);
      expect((yield* runView(service, run.id)).state).toBe("running");

      control.offer({ type: "agent_start" });
      control.settle("New report.");
      yield* yieldUntil(() => projections.at(-1)?.runs[0]?.state === "completed");
      yield* TestClock.adjust("100 millis");
      yield* yieldUntil(() => notifications.length === 1);
      expect(reportsAtRoot(notifications)).toEqual(["New report."]);
    });
  });

  it.effect("revalidates the parent before a fallback candidate takes over a child", () =>
    Effect.gen(function* () {
      const gate = yield* gatedReportArchive;
      const entered = yield* Deferred.make<void>();
      const retry = yield* Deferred.make<void>();
      const { fake, layer } = localServiceFixture({ archiveReport: gate.archive });
      yield* withService(layer, function* (service) {
        const parent = yield* service.start(request());
        const child = yield* service
          .startSessionOwnedFrom(
            parent.id,
            request({
              model: "openai-codex/mismatched-model",
              routeFallback: ({ selection, failed }) =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(retry)),
                  Effect.as({ skippedCandidates: [failed], next: { ...request(), selection, routeContinuation: reviewerContinuation(1) } }),
                ),
            }),
          )
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(entered);
        fake.controls[0]!.settle("Parent done.");
        yield* Deferred.await(gate.entered);
        yield* Deferred.succeed(retry, undefined);
        yield* yieldTurns(25);
        yield* Deferred.succeed(gate.release, undefined);
        expect(yield* Fiber.join(child)).toMatchObject({ code: "parent_run_disconnected" });
        expect(fake.controls).toHaveLength(2);
      });
    }),
  );

  it.effect("includes a reserved report in the retirement flush", () =>
    whileReportSaves("retiring-while-archiving", (saving) =>
      Effect.gen(function* () {
        const { gate, service, notifications } = saving;
        const retiring = yield* service.retireDelivery.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(retiring);
        expect(reportsAtRoot(notifications)).toEqual(["Old report."]);
      }),
    ),
  );

  it.effect("orders a parent stop after its child's pending report", () =>
    whileReportSaves("stopped-while-archiving", (saving) =>
      Effect.gen(function* () {
        const { gate, service, run } = saving;
        const stopping = yield* service.stop(run.id).pipe(Effect.forkChild({ startImmediately: true }));
        yield* yieldTurns(25);
        expect(stopping.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(gate.release, undefined);
        expect(yield* Fiber.join(stopping)).toMatchObject({ state: "completed", finalText: "Old report." });
        yield* expectOldReportKept(saving);
      }),
    ),
  );

  it.effect("refuses guidance sent while the report file is saved once the report settles", () =>
    whileReportSaves("archiving-child", (saving) =>
      Effect.gen(function* () {
        const { gate, service, run, control, notifications } = saving;
        const prompts = control.commandTypes("prompt").length;

        control.answerNextGuidance("started");
        const sending = yield* service.send(run.id, "Also check the lexer.").pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* yieldTurns(25);
        yield* Deferred.succeed(gate.release, undefined);

        // No restarted turn exists for the old report to abandon.
        expect(yield* Fiber.join(sending)).toMatchObject({ code: "agent_unavailable" });
        expect(control.commandTypes("prompt")).toHaveLength(prompts);
        yield* expectOldReportKept(saving);
        yield* TestClock.adjust("100 millis");
        yield* yieldUntil(() => notifications.length === 1);
        expect(reportsAtRoot(notifications)).toEqual(["Old report."]);
      }),
    ),
  );

  it.effect("doesn't acknowledge a pause requested while the report file is saved", () =>
    whileReportSaves("paused-while-archiving", (saving) =>
      Effect.gen(function* () {
        const { gate, service, run } = saving;
        const pausing = yield* service.interrupt(run.id).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* yieldTurns(25);
        yield* Deferred.succeed(gate.release, undefined);

        expect(yield* Fiber.join(pausing)).toMatchObject({ code: "interrupt_state_invalid" });
        yield* expectOldReportKept(saving);
      }),
    ),
  );

  it.effect("keeps the report when handled guidance and a backend failure meet its file save", () =>
    whileReportSaves("failing-while-archiving", (saving) =>
      Effect.gen(function* () {
        const { gate, service, run, control, notifications } = saving;
        control.answerNextGuidance("handled");
        const sending = yield* service.send(run.id, "/compact").pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* yieldTurns(25);
        control.failExit("transport read failed");
        yield* yieldTurns(25);
        yield* Deferred.succeed(gate.release, undefined);

        expect(yield* Fiber.join(sending)).toMatchObject({ code: "agent_unavailable" });
        yield* yieldTurns(25);
        yield* expectOldReportKept(saving);
        yield* TestClock.adjust("100 millis");
        yield* yieldUntil(() => notifications.length === 1);
        expect(reportsAtRoot(notifications)).toEqual(["Old report."]);
      }),
    ),
  );

  it.effect("fails guidance that the child handled before it reached the model", () => {
    const { fake, layer } = localServiceFixture();
    return withService(layer, function* (service) {
      const run = yield* service.start(request({ name: "handled-guidance" }));
      fake.controls[0]!.answerNextGuidance("handled");

      const failure = yield* service.send(run.id, "/compact").pipe(Effect.flip);
      expect(failure).toMatchObject({ code: "guidance_not_delivered" });
      const { state, sessionEvents } = yield* runView(service, run.id);
      expect(state).toBe("running");
      expect(Arr.some(sessionEvents, (event) => event.type === "notice")).toBe(false);
    });
  });
});
