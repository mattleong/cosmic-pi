import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { yieldUntil } from "pi-cosmic-core/testing";
import { captureSubagentControlExpectation } from "../../src/run/model.ts";
import { SubagentService } from "../../src/run/service.ts";
import { completeLocalRun, fakeWriterLeaseLayer, leaseCounts, localServiceFixture, request, runView, yieldTurns } from "./fixtures/service-harness.ts";

const schedule = Effect.gen(function* () {
  const actions = yield* Random.shuffle(["settle", "acknowledge", "stop", "cancel", "shutdown"] as const);
  return {
    respawn: yield* Random.nextBoolean,
    overlapShutdown: yield* Random.nextBoolean,
    disposition: (yield* Random.nextBoolean) ? ("started" as const) : ("queued" as const),
    actions,
    gaps: yield* Effect.replicateEffect(Random.nextIntBetween(0, 8), actions.length),
  };
});

const exercise = (seed: number) =>
  Effect.gen(function* () {
    const plan = yield* schedule.pipe(Random.withSeed(seed));
    const leases = leaseCounts();
    const { fake, projections, notifications, layer } = localServiceFixture({}, undefined, undefined, fakeWriterLeaseLayer({ counts: leases }));
    const owner = yield* Scope.fork(yield* Effect.scope);
    const close = Scope.close(owner, Exit.void);
    const service = Context.get(yield* Layer.buildWithScope(layer, owner), SubagentService);
    const original = yield* service.start(request({ writeIntent: "writer" }));
    const { id } = original;
    if (plan.respawn) yield* completeLocalRun(service, fake.controls[0]!, id);
    else yield* service.interrupt(id);

    // Competing resumes share one authority; old running-state controls cannot follow the winner into its new turn.
    const previous = yield* runView(service, id);
    const expected = captureSubagentControlExpectation(previous);
    const resumes = yield* Effect.all(
      ["first", "second"].map((message) => service.resume(id, message, expected).pipe(Effect.result)),
      { concurrency: "unbounded" },
    );
    expect(resumes.filter((result) => result._tag === "Success")).toHaveLength(1);
    const stale = captureSubagentControlExpectation(original);
    yield* service.send(id, "stale", stale).pipe(Effect.flip);
    yield* service.stop(id, stale).pipe(Effect.flip);
    const child = fake.controls.at(-1)!;
    expect(child.sent("steer")).toBe(false);
    expect(yield* runView(service, id)).toMatchObject({ state: "running", assignmentEpoch: original.assignmentEpoch + 1 });
    expect(fake.controls).toHaveLength(plan.respawn ? 2 : 1);

    const ack = yield* Deferred.make<void>();
    const cleanup = yield* Deferred.make<void>();
    child.gateNextSend("steer", ack);
    child.answerNextGuidance(plan.disposition);
    child.gateRelease(cleanup);
    yield* Effect.gen(function* () {
      const sending = yield* service.send(id, "guidance").pipe(Effect.forkScoped);
      yield* yieldUntil(() => child.sent("steer"));
      const actions = {
        settle: Effect.sync(() => child.settle("last report")),
        acknowledge: Deferred.succeed(ack, undefined).pipe(Effect.asVoid),
        stop: service.stop(id).pipe(Effect.asVoid),
        cancel: Fiber.interrupt(sending),
        shutdown: plan.overlapShutdown ? close : Effect.void,
      };
      const fibers = [];
      for (const [index, action] of plan.actions.entries()) {
        const fiber = yield* actions[action].pipe(Effect.forkScoped({ startImmediately: true }));
        fibers.push({ action, fiber });
        yield* yieldTurns(plan.gaps[index]!);
      }
      if (plan.overlapShutdown) expect(fibers.find(({ action }) => action === "shutdown")!.fiber.pollUnsafe()).toBeUndefined();
      expect(child.released()).toBe(0);
      expect(leases.acquire - leases.release).toBe(1);
      yield* Deferred.succeed(cleanup, undefined);
      for (const { action, fiber } of fibers) {
        // Session retirement can revoke a pending stop; it must still join its cleanup.
        if (action === "stop" && plan.overlapShutdown) expect(Exit.hasDies(yield* Fiber.await(fiber))).toBe(false);
        else yield* Fiber.join(fiber);
      }
      const sent = yield* Fiber.await(sending);
      expect(Exit.hasDies(sent)).toBe(false);
      if (plan.actions[0] === "cancel") expect(Exit.hasInterrupts(sent)).toBe(true);
      if (!plan.overlapShutdown) {
        const final = yield* runView(service, id);
        expect(["completed", "stopped"]).toContain(final.state);
        if (final.state === "completed") expect(final).toMatchObject({ finalText: "last report", reportGeneration: previous.reportGeneration + 1 });
        else expect(final.reportGeneration).toBe(previous.reportGeneration);
      }
      yield* close;
      expect(leases.release).toBe(leases.acquire);
      expect(fake.reclaimedRunIds).toEqual([id]);
      const published = projections.length;
      const delivered = notifications.length;
      for (const control of fake.controls) {
        control.settle("stale report");
        control.exit(1);
      }
      yield* TestClock.adjust("30 seconds");
      expect(projections).toHaveLength(published);
      expect(notifications).toHaveLength(delivered);
      for (const control of fake.controls) expect(control.released()).toBe(1);
    }).pipe(Effect.ensuring(Deferred.succeed(ack, undefined)), Effect.ensuring(Deferred.succeed(cleanup, undefined)));
  });

const rounds = Number(process.env.COSMIC_STRESS_ROUNDS ?? 6);
const firstSeed = Number(process.env.COSMIC_STRESS_SEED ?? 42);
if (!Number.isSafeInteger(rounds) || rounds < 1 || !Number.isSafeInteger(firstSeed) || !Number.isSafeInteger(firstSeed + rounds))
  throw new Error("Expected a positive round count and integer seed");
for (let index = 0; index < rounds; index++) {
  const seed = firstSeed + index;
  it.effect(`isolates assignment controls and drains cancelled work (COSMIC_STRESS_SEED=${seed})`, () => exercise(seed));
}
