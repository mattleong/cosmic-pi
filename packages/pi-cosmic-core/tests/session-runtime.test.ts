import { expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vitest";
import { makePiManagedRuntime, makePiSessionRuntimeSlot, type PiManagedRuntime, type PiSessionHandle } from "../index.ts";
import { capturedTelemetrySnapshot, makeCapturedLogger, makeLifecycleProbe } from "../testing.ts";

const fakeRuntime = (run: PiManagedRuntime<never, never>["run"], dispose: () => Promise<void>): PiManagedRuntime<never, never> => ({
  run,
  fork: () => {
    throw new Error("unused");
  },
  dispose,
});

const hostRuntime = <R, E>(layer: Layer.Layer<R, E>) => makePiManagedRuntime(layer);

const runStartup: PiManagedRuntime<never, never>["run"] = (effect) => Effect.runPromise(effect);

it.effect("exposes runtime execution only after activation and revokes retained handles before disposal", () =>
  Effect.gen(function* () {
    const handles: PiSessionHandle<never, never>[] = [];
    const startup = yield* Deferred.make<void>();
    const ready = yield* Deferred.make<void>();
    const disposing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const effects: string[] = [];
    const record = (event: string) => Effect.sync(() => effects.push(event));
    const slot = makePiSessionRuntimeSlot<number, never, never, never>({
      makeRuntime: (input) =>
        hostRuntime(
          input === 1
            ? Layer.effectDiscard(Effect.addFinalizer(() => Deferred.succeed(disposing, undefined).pipe(Effect.andThen(Deferred.await(release)))))
            : Layer.empty,
        ),
      startup: () => Deferred.succeed(startup, undefined).pipe(Effect.andThen(Deferred.await(ready))),
      onActivated: (_, session) => void handles.push(session),
    });

    const starting = slot.start(1);
    yield* Deferred.await(startup);
    expect(slot.current()).toBeUndefined();
    expect(slot.fork(record("premature fork"))).toBeUndefined();
    yield* Effect.promise(() => expect(slot.run(record("premature run"))).rejects.toMatchObject({ operation: "run" }));
    yield* Deferred.succeed(ready, undefined);
    yield* Effect.promise(() => starting);
    const first = handles[0];
    if (!first) throw new Error("Expected activation");
    const late = yield* Deferred.make<void>();
    const publication = Effect.runPromise(Deferred.await(late)).then(() => first.publish(() => effects.push("late")));
    yield* Effect.promise(() => first.run(record("first")));
    expect(first.publish(() => effects.push("current"))).toBe(true);
    const replacing = slot.start(2);
    expect(first.isCurrent()).toBe(false);
    expect(first.publish(() => effects.push("retiring"))).toBe(false);
    yield* Deferred.await(disposing);
    expect(first.fork(record("disposing"))).toBeUndefined();
    yield* Deferred.succeed(release, undefined);
    yield* Effect.promise(() => replacing);
    yield* Deferred.succeed(late, undefined);
    expect(yield* Effect.promise(() => publication)).toBe(false);
    expect(first.fork(record("stale fork"))).toBeUndefined();
    yield* Effect.promise(() => expect(first.run(record("stale run"))).rejects.toMatchObject({ operation: "run" }));
    yield* Effect.promise(() => slot.run(record("second")));
    yield* Effect.promise(() => slot.shutdown());
    expect(effects).toEqual(["first", "current", "second"]);
  }),
);

it.effect("rolls back partial registration without admitting callbacks or publishing a broken generation", () =>
  Effect.gen(function* () {
    const probe = makeLifecycleProbe("acquire", "release");
    const events: string[] = [];
    let retained: PiSessionHandle<never, never> | undefined;
    const slot = makePiSessionRuntimeSlot<number, never, never, never>({
      makeRuntime: () => hostRuntime(probe.layer),
      startup: () => Effect.void,
      onActivated: (input, session) => {
        retained = session;
        if (slot.current()) events.push("premature publication");
        if (session.fork(Effect.void)) events.push("premature fork");
        session.publish(() => events.push("premature publication"));
        if (input === 1) throw new Error("registration failed");
      },
      onPublished: (input, session) => {
        if (slot.current() === session) events.push(`published:${input}`);
        throw new Error("optional integration failed");
      },
      onDeactivated: (input) => {
        if (!retained?.isCurrent()) events.push(`revoked:${input}`);
      },
      onStartFailure: (input) => events.push(`failed:${input}`),
    });
    expect(yield* Effect.promise(() => slot.start(1))).toBeUndefined();
    expect(probe.events).toEqual(["acquire", "release"]);
    expect(slot.isActive()).toBe(false);
    const leaked = retained;
    if (!leaked) throw new Error("Missing registration handle");
    expect(leaked.publish(() => events.push("late"))).toBe(false);
    yield* Effect.promise(() => expect(leaked.run(Effect.void)).rejects.toMatchObject({ operation: "run" }));
    expect(yield* Effect.promise(() => slot.start(2))).toBe(2);
    expect(slot.isActive()).toBe(true);
    expect(events).toEqual(["revoked:1", "failed:1", "published:2"]);
    yield* Effect.promise(() => slot.shutdown());
  }),
);

it.effect("a replacement triggered during registration supersedes the failed registration", () =>
  Effect.gen(function* () {
    const published: number[] = [];
    const failed: number[] = [];
    let successor: Promise<number | undefined> | undefined;
    const slot = makePiSessionRuntimeSlot<number, never>({
      makeRuntime: () => hostRuntime(Layer.empty),
      startup: () => Effect.void,
      onActivated: (input) => {
        if (input === 1) {
          successor = slot.start(2);
          throw new Error("superseded");
        }
      },
      onPublished: (input) => published.push(input),
      onStartFailure: (input) => failed.push(input),
    });
    expect(yield* Effect.promise(() => slot.start(1))).toBeUndefined();
    expect(yield* Effect.promise(() => Promise.resolve(successor))).toBe(2);
    expect(published).toEqual([2]);
    expect(failed).toEqual([]);
    yield* Effect.promise(() => slot.shutdown());
  }),
);

it.effect("a start triggered by deactivation still waits for disposal", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const release = yield* Deferred.make<void>();
    const disposing = yield* Deferred.make<void>();
    let successor: Promise<number | undefined> | undefined;
    const slot = makePiSessionRuntimeSlot<number, never>({
      makeRuntime: (input) => {
        events.push(`start:${input}`);
        return fakeRuntime(runStartup, () =>
          Effect.runPromise(Deferred.succeed(disposing, undefined).pipe(Effect.andThen(Deferred.await(release)))).then(() => {
            return void events.push(`disposed:${input}`);
          }),
        );
      },
      startup: () => Effect.void,
      onDeactivated: (input) => {
        if (input === 1) successor = slot.start(2);
      },
    });
    yield* Effect.promise(() => slot.start(1));
    const shutdown = slot.shutdown();
    yield* Deferred.await(disposing);
    yield* Deferred.succeed(release, undefined);
    yield* Effect.promise(() => Promise.all([shutdown, successor]));
    expect(events).toEqual(["start:1", "disposed:1", "start:2"]);
    yield* Effect.promise(() => slot.shutdown());
  }),
);

it.effect("revokes callbacks captured by a failed runtime factory", () =>
  Effect.gen(function* () {
    let owns: (() => boolean) | undefined;
    const slot = makePiSessionRuntimeSlot<void, never>({
      makeRuntime: (_, isCurrent) => {
        owns = isCurrent;
        throw new Error("construction failed");
      },
      startup: () => Effect.void,
    });
    expect(yield* Effect.promise(() => slot.start(undefined))).toBeUndefined();
    expect(owns?.()).toBe(false);
  }),
);

it.effect("reports only the disposal failure class once, without breaking replacement or shutdown", () =>
  Effect.gen(function* () {
    const diagnostics: string[] = [];
    const slot = makePiSessionRuntimeSlot<boolean, never>({
      makeRuntime: (reject) =>
        fakeRuntime(runStartup, () => {
          if (reject) return Promise.reject(new Error("private details"));
          throw new Error("more private details");
        }),
      startup: () => Effect.void,
      onDisposeFailure: (failure) => {
        diagnostics.push(failure);
        throw new Error("broken reporter");
      },
    });
    yield* Effect.promise(() => slot.start(true));
    yield* Effect.promise(() => slot.start(false));
    expect(slot.isActive()).toBe(true);
    yield* Effect.promise(() => Promise.all([slot.shutdown(), slot.shutdown()]));
    expect(diagnostics).toEqual(["rejection", "throw"]);
  }),
);

function abortStalledStart() {
  const events: string[] = [];
  const startedGate = Deferred.makeUnsafe<void>();
  const disposalGate = Deferred.makeUnsafe<void>();
  const started = Effect.runPromise(Deferred.await(startedGate));
  const disposal = Effect.runPromise(Deferred.await(disposalGate));
  const slot = makePiSessionRuntimeSlot<number, never, never, never>({
    makeRuntime: (input) =>
      fakeRuntime(
        (effect, signal) => {
          events.push(`run:${input}`);
          if (input !== 1) {
            return runStartup(effect);
          }
          Deferred.doneUnsafe(startedGate, Effect.void);
          return Effect.runPromise(Effect.never, signal ? { signal } : undefined);
        },
        () => {
          events.push(`dispose:${input}`);
          return input === 1 ? disposal : Promise.resolve();
        },
      ),
    startup: () => Effect.void,
  });
  const releaseDisposal = () => void Deferred.doneUnsafe(disposalGate, Effect.void);
  const controller = new AbortController();
  return Effect.gen(function* () {
    const first = slot.start(1, controller.signal);
    yield* Effect.promise(() => started);
    controller.abort();
    expect(yield* Effect.promise(() => first)).toBeUndefined();
    return { events, releaseDisposal, slot };
  });
}

it.effect("replaces a stalled runtime and releases every acquired layer exactly once", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const activations: number[] = [];
    const firstStarted = yield* Deferred.make<void>();
    const slot = makePiSessionRuntimeSlot<number, never, never, never>({
      makeRuntime: (input) =>
        hostRuntime(
          Layer.effectDiscard(
            Effect.acquireRelease(
              Effect.sync(() => events.push(`acquire:${input}`)),
              () => Effect.sync(() => events.push(`release:${input}`)),
            ),
          ),
        ),
      startup: (input) => (input === 1 ? Deferred.succeed(firstStarted, undefined).pipe(Effect.andThen(Effect.never)) : Effect.void),
      onActivated: (input) => void activations.push(input),
    });

    const first = slot.start(1);
    yield* Deferred.await(firstStarted);
    const second = slot.start(2);
    const tokens = yield* Effect.promise(() => Promise.all([first, second]));
    expect(tokens[0]).toBeUndefined();
    expect(tokens[1]).toBe(2);
    expect(events).toEqual(["acquire:1", "release:1", "acquire:2"]);
    expect(activations).toEqual([2]);

    yield* Effect.promise(() => slot.shutdown());
    yield* Effect.promise(() => slot.shutdown());
    expect(events).toEqual(["acquire:1", "release:1", "acquire:2", "release:2"]);
  }),
);

it.effect("ends captured command authority at the next lifecycle change, never restoring it", () =>
  Effect.gen(function* () {
    const startupEntered = yield* Deferred.make<void>();
    const releaseStartup = yield* Deferred.make<void>();
    const slot = makePiSessionRuntimeSlot<"ready" | "fail", never, "startup", never>({
      makeRuntime: () => hostRuntime(Layer.empty),
      startup: (input) =>
        input === "fail" ? Effect.fail("startup" as const) : Deferred.succeed(startupEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseStartup))),
    });

    const beforeStart = slot.captureAuthority();
    expect(beforeStart()).toBe(true);
    const starting = slot.start("ready");
    expect(beforeStart()).toBe(false);

    yield* Deferred.await(startupEntered);
    const duringStartup = slot.captureAuthority();
    yield* Deferred.succeed(releaseStartup, undefined);
    expect(yield* Effect.promise(() => starting)).toBe(1);
    expect(duringStartup()).toBe(true);

    const active = slot.captureAuthority();
    expect(yield* Effect.promise(() => slot.start("fail"))).toBeUndefined();
    expect(active()).toBe(false);
    const afterFailure = slot.captureAuthority();
    expect(afterFailure()).toBe(true);
    yield* Effect.promise(() => slot.shutdown());
    expect(afterFailure()).toBe(false);
    expect(Arr.some([beforeStart, duringStartup, active], (current) => current())).toBe(false);
  }),
);

it.effect("releases acquired resources after startup failure", () =>
  Effect.gen(function* () {
    const probe = makeLifecycleProbe("acquire", "release");
    const failures: number[] = [];
    const slot = makePiSessionRuntimeSlot<void, never, "startup", never>({
      makeRuntime: () => hostRuntime(probe.layer),
      startup: () => Effect.fail("startup" as const),
      onStartFailure: (_input, token) => failures.push(token),
    });
    expect(yield* Effect.promise(() => slot.start(undefined))).toBeUndefined();
    expect(probe.events).toEqual(["acquire", "release"]);
    expect(failures).toEqual([1]);
  }),
);

class CredentialRejected extends Schema.TaggedError<CredentialRejected, { readonly brand: unique symbol }>()("CredentialRejected", {
  message: Schema.String,
}) {}

const failedStartupLogs = (startup: () => Effect.Effect<void, unknown>) =>
  Effect.gen(function* () {
    const captured = makeCapturedLogger();
    const logsAtDisposal: unknown[][] = [];
    const failures: number[] = [];
    const slot = makePiSessionRuntimeSlot<void, never, unknown, never>({
      makeRuntime: () =>
        fakeRuntime(
          (effect) => Effect.runPromise(effect.pipe(Effect.provide(captured.layer))),
          () => {
            logsAtDisposal.push([...captured.entries]);
            return Promise.resolve();
          },
        ),
      startup,
      onStartFailure: (_input, token) => failures.push(token),
    });
    expect(yield* Effect.promise(() => slot.start(undefined))).toBeUndefined();
    expect(failures).toEqual([1]);
    // Logged once, before the runtime that owns the logger is disposed.
    expect(logsAtDisposal).toEqual([captured.entries]);
    expect(captured.entries).toHaveLength(1);
    return capturedTelemetrySnapshot(captured);
  });

it.effect("records only a static failure class before disposing a failed startup", () =>
  Effect.gen(function* () {
    const secret = "sk-live-0123456789";
    const typed = yield* failedStartupLogs(() => Effect.fail(CredentialRejected.make({ message: `rejected ${secret}` })));
    // A tag is caller-controlled text, so even a well-formed one is never echoed.
    const secretTag = yield* failedStartupLogs(() => Effect.fail({ _tag: secret }));
    expect(typed).toContain("failure");
    expect(secretTag).toContain("failure");
    expect(typed).not.toContain("CredentialRejected");
    const thrown = yield* failedStartupLogs(() => {
      throw new Error(`startup crashed with ${secret}`);
    });
    expect(thrown).toContain("defect");
    expect(typed + secretTag + thrown).not.toContain(secret);
  }),
);

const stalledSlot = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  let interruptions = 0;
  let settlements = 0;
  const slot = makePiSessionRuntimeSlot<void, never, never, never>({
    makeRuntime: () => hostRuntime(Layer.empty),
    startup: () =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(() => void interruptions++)),
      ),
    onActivated: () => void settlements++,
    onStartFailure: () => void settlements++,
  });
  return { slot, started, counts: () => ({ interruptions, settlements }) };
});

it.effect("host abort interrupts a stalled startup once, silently, and removes its listener", () =>
  Effect.gen(function* () {
    const { slot, started, counts } = yield* stalledSlot;
    const controller = new AbortController();
    const addEventListener = vi.spyOn(controller.signal, "addEventListener");
    const removeEventListener = vi.spyOn(controller.signal, "removeEventListener");
    const startup = slot.start(undefined, controller.signal);
    yield* Deferred.await(started);

    controller.abort();
    expect(yield* Effect.promise(() => startup)).toBeUndefined();
    expect(counts()).toEqual({ interruptions: 1, settlements: 0 });
    const listener = addEventListener.mock.calls[0]?.[1];
    expect(removeEventListener).toHaveBeenCalledWith("abort", listener);
  }),
);

it.effect("waits for aborted runtime disposal before starting a replacement", () =>
  Effect.gen(function* () {
    const harness = yield* abortStalledStart();
    let replacementSettled = false;
    const replacement = harness.slot.start(2).then((token) => {
      replacementSettled = true;
      return token;
    });
    yield* Effect.promise(() => Promise.resolve());
    expect(replacementSettled).toBe(false);
    expect(harness.events).not.toContain("run:2");

    harness.releaseDisposal();
    expect(yield* Effect.promise(() => replacement)).toBe(3);
    expect(harness.events).toEqual(["run:1", "dispose:1", "run:2"]);
    yield* Effect.promise(() => harness.slot.shutdown());
  }),
);
