import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { makePiManagedRuntime, piHostLoggerLayer } from "../src/runtime/runtime.ts";
import { extensionApiFixture } from "../testing.ts";
import { silencedConsole } from "./support/spies.ts";

for (const reason of ["aborted", "disposing"] as const) {
  it.effect(`does not start even synchronous work when admission is already ${reason}`, () =>
    Effect.gen(function* () {
      const runtime = yield* Effect.acquireRelease(
        Effect.sync(() => makePiManagedRuntime(extensionApiFixture(), Layer.empty)),
        (managed) => Effect.promise(() => managed.dispose()),
      );
      yield* Effect.promise(() => runtime.run(Effect.void));
      const signal = reason === "aborted" ? AbortSignal.abort() : undefined;
      const work: string[] = [];
      const closing = reason === "disposing" ? runtime.dispose() : Promise.resolve();
      const run = runtime.run(
        Effect.sync(() => work.push("run")),
        signal,
      );
      const fork = runtime.fork(
        Effect.sync(() => work.push("fork")),
        signal,
      );
      yield* Effect.promise(() => expect(run).rejects.toBeDefined());
      expect(Exit.hasInterrupts(yield* Fiber.await(fork))).toBe(true);
      yield* Effect.promise(() => closing);
      expect(work).toEqual([]);
    }),
  );
}

it.effect("keeps Effect log output off the TTY console", () =>
  Effect.gen(function* () {
    const consoleCalls = yield* silencedConsole;
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() => makePiManagedRuntime(extensionApiFixture({}), Layer.empty)),
      (managed) => Effect.promise(() => managed.dispose()),
    );
    yield* Effect.promise(() => runtime.run(Effect.logWarning("Subscription usage recovery: refresh_failed.")));
    yield* Effect.logWarning("standalone host logger must stay off the TTY").pipe(Effect.provide(piHostLoggerLayer));
    expect(consoleCalls()).toBe(0);
  }),
);
