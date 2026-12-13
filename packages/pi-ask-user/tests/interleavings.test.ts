import { assert, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Random from "effect/Random";
import * as Scheduler from "effect/Scheduler";
import { pausedScheduler } from "pi-cosmic-core/testing";
import type { AsyncQuestionnaireSnapshot } from "../src/questionnaire/async-model.ts";
import { noQuestionnaireActivity, type AskUserHost } from "../src/questionnaire/service.ts";
import { acquireService, asyncRequest, cancelled, forkNow, keyedRequest, submitted } from "./support/questionnaire.ts";

const rounds = Number(process.env.COSMIC_STRESS_ROUNDS ?? 6);
const firstSeed = Number(process.env.COSMIC_STRESS_SEED ?? 42);
if (!Number.isSafeInteger(rounds) || rounds < 1 || !Number.isSafeInteger(firstSeed) || !Number.isSafeInteger(firstSeed + rounds)) {
  throw new Error("Expected a positive COSMIC_STRESS_ROUNDS and safe integer COSMIC_STRESS_SEED range");
}

const answer = (key: string) => submitted({ key, kind: "choices", values: ["a"], labels: ["A"] });

const scenarios = [
  { actions: "race", interrupt: true },
  { actions: "race", interrupt: false },
  { actions: "cancel", interrupt: true },
  { actions: "answer", interrupt: true },
] as const;

const round = Effect.gen(function* () {
  const paused = pausedScheduler();
  const dispatcher = paused.scheduler.makeDispatcher();
  const controlled = Effect.provideService(Scheduler.Scheduler, paused.scheduler);
  const answers = yield* Effect.forEach(scenarios, () => Deferred.make<void>());
  const messages: AsyncQuestionnaireSnapshot[] = [];
  const cancellations = new Map<string, Effect.Effect<void>>();
  const mounted: number[] = [];
  const released: number[] = [];
  const host: AskUserHost = (request, presence) =>
    Effect.gen(function* () {
      const key = request.questions[0]!.key;
      const index = Number(key);
      expect(released).toEqual(mounted);
      mounted.push(index);
      if (presence) yield* Deferred.succeed(presence.opened, undefined);
      yield* Deferred.await(answers[index]!).pipe(Effect.ensuring(Effect.sync(() => released.push(index))));
      return answer(key);
    });
  const service = yield* acquireService(
    host,
    (snapshot) =>
      Effect.sync(() => {
        messages.push(snapshot);
      }),
    undefined,
    {
      ...noQuestionnaireActivity,
      admitted: (id, _, cancel) =>
        Effect.sync(() => {
          cancellations.set(id, cancel);
        }),
    },
  );

  yield* Effect.addFinalizer(() => Effect.sync(paused.resume));

  // All requests have an await owner before the first answer. Activity cancellation
  // competes with the host, but (unlike control.cancel) never claims a receipt.
  const requests = yield* Effect.forEach(answers, (gate, index) =>
    Effect.gen(function* () {
      const key = String(index);
      const start = yield* forkNow(service.startAsync({ ...asyncRequest, ...keyedRequest(key) }).pipe(controlled));
      dispatcher.flush();
      const { requestId, deliveryId } = yield* Fiber.join(start);
      const waiter = yield* forkNow(service.controlAsync({ action: "await", requestId }).pipe(controlled));
      return { requestId, deliveryId, key, waiter, gate, scenario: scenarios[index]! };
    }),
  );
  const actions = requests.flatMap(({ requestId, waiter, gate, scenario }) => [
    ...(scenario.actions === "cancel" ? [] : [Deferred.succeed(gate, undefined).pipe(Effect.asVoid)]),
    ...(scenario.actions === "answer" ? [] : [cancellations.get(requestId)!]),
    ...(scenario.interrupt ? [Effect.sync(() => waiter.interruptUnsafe())] : []),
  ]);
  for (const action of yield* Random.shuffle(actions)) {
    yield* action;
    const steps = yield* Random.nextIntBetween(0, 6);
    for (let i = 0; i < steps; i++) paused.step();
  }
  dispatcher.flush();
  expect(released).toEqual(mounted);
  expect(mounted).toEqual(mounted.toSorted((a, b) => a - b));
  for (const { requestId, deliveryId, key, waiter, scenario } of requests) {
    const receipt = waiter.pollUnsafe();
    assert(receipt);
    const [result] = (yield* service.controlAsync({ action: "status", requestId })).requests;
    assert(result);
    const wasCancelled = scenario.actions === "cancel" || (scenario.actions === "race" && result.status === "cancelled");
    const outcome = wasCancelled ? cancelled : answer(key);
    expect(result).toMatchObject({ requestId, deliveryId, outcome, status: outcome.outcome });
    const automatic = messages.filter((message) => message.requestId === requestId);
    if (Exit.isSuccess(receipt)) {
      expect(receipt.value.requests).toEqual([result]);
      expect(result.delivery).toBe("waiter");
      expect(automatic).toHaveLength(0);
    } else {
      expect(scenario.interrupt && Exit.hasInterrupts(receipt)).toBe(true);
      expect(result.delivery).toBe("sent");
      expect(automatic).toMatchObject([{ deliveryId, outcome }]);
    }
  }
});

for (let index = 0; index < rounds; index++) {
  const seed = firstSeed + index;
  it.effect(`queued answers, cancellations and interrupted awaits retain exactly one delivery owner (seed ${seed})`, () => round.pipe(Random.withSeed(seed)));
}
