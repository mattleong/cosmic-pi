import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { invokeBestEffort, invokeHostCallback } from "../host-session.ts";
import type { PiApi } from "./pi-api.ts";
import type { PiManagedRuntime } from "./runtime.ts";

declare const PiSessionRuntimeSlotRuntimeError: unique symbol;

export class PiSessionRuntimeError extends Schema.TaggedError<PiSessionRuntimeError, { readonly brand: unique symbol }>()("PiSessionRuntimeError", {
  operation: Schema.String,
  message: Schema.String,
}) {}

interface PiSessionRuntimeHooks<Input, R, StartupError, RuntimeError, StartupValue = void> {
  readonly makeRuntime: (input: Input) => PiManagedRuntime<R, RuntimeError>;
  readonly startup: (input: Input) => Effect.Effect<StartupValue, StartupError, PiApi | R>;
  readonly onActivated?: (input: Input, token: number, value: StartupValue) => void;
  readonly onDeactivated?: (input: Input, token: number) => void;
  readonly onStartFailure?: (input: Input, token: number) => void;
}

export interface PiSessionRuntimeSlot<Input, R, RuntimeError = unknown> {
  readonly [PiSessionRuntimeSlotRuntimeError]?: Types.Covariant<RuntimeError>;
  readonly start: (input: Input, signal?: AbortSignal) => Promise<number | undefined>;
  readonly run: <A, E>(effect: Effect.Effect<A, E, PiApi | R>, signal?: AbortSignal) => Promise<A>;
  readonly fork: <A, E>(effect: Effect.Effect<A, E, PiApi | R>, signal?: AbortSignal) => Fiber.Fiber<A, E | RuntimeError> | undefined;
  readonly shutdown: () => Promise<void>;
  readonly isActive: () => boolean;
  readonly isCurrent: (token: number) => boolean;
  readonly captureAuthority: () => () => boolean;
}

type Active<Input, R, RuntimeError> = {
  readonly input: Input;
  readonly token: number;
  readonly runtime: PiManagedRuntime<R, RuntimeError>;
  readonly removeAbort: () => void;
  activated: boolean;
  disposal?: Promise<void>;
};

/** A static failure class. Error tags and messages are caller-controlled text and may carry credentials, so neither is ever logged. */
const startupFailureClass = (cause: Cause.Cause<unknown>): "failure" | "defect" | "unknown" =>
  Cause.hasFails(cause) ? "failure" : Cause.hasDies(cause) ? "defect" : "unknown";

/**
 * The slot reports a failed startup to its consumer without a reason, and disposal follows, so the runtime's own logger records the failure class first.
 * Interruption is replacement or abort.
 */
const logStartupFailure = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning(`pi-cosmic-core.runtime.startup failed: ${startupFailureClass(cause)}.`);

const dispose = (runtime: Pick<PiManagedRuntime<never>, "dispose">): Promise<void> =>
  Promise.resolve()
    .then(() => runtime.dispose())
    .catch(() => undefined);

export function makePiSessionRuntimeSlot<Input, R, StartupError = unknown, RuntimeError = unknown, StartupValue = void>(
  hooks: PiSessionRuntimeHooks<Input, R, StartupError, RuntimeError, StartupValue>,
): PiSessionRuntimeSlot<Input, R, RuntimeError> {
  let generation = 0;
  let authorityEpoch = 0;
  let active: Active<Input, R, RuntimeError> | undefined;
  let transition: Promise<unknown> = Promise.resolve();

  const removeActive = (expected?: Active<Input, R, RuntimeError>): Promise<void> => {
    const current = active;
    if (!current || (expected && current !== expected)) return Promise.resolve();
    active = undefined;
    authorityEpoch++;
    invokeBestEffort(current.removeAbort);
    invokeBestEffort(() => hooks.onDeactivated?.(current.input, current.token));
    current.disposal ??= dispose(current.runtime);
    return current.disposal;
  };

  const serialize = <A>(operation: () => Promise<A>): Promise<A> => {
    const result = transition.then(operation, operation);
    transition = result.catch(() => undefined);
    return result;
  };

  const shutdown = () => {
    ++generation;
    authorityEpoch++;
    const removal = removeActive();
    return serialize(() => removal);
  };

  const start = (input: Input, signal?: AbortSignal) => {
    const token = ++generation;
    authorityEpoch++;
    const previousDisposal = removeActive();
    const failed = () => {
      if (token === generation) invokeBestEffort(() => hooks.onStartFailure?.(input, token));
      return undefined;
    };
    return serialize(() =>
      previousDisposal.then(() => {
        if (token !== generation) return undefined;
        const runtime = invokeHostCallback(() => hooks.makeRuntime(input), undefined);
        if (!runtime) return failed();

        const isCurrent = () => active === current && token === generation;
        const abort = () => {
          if (isCurrent()) shutdown().catch(() => undefined);
        };
        const current: Active<Input, R, RuntimeError> = {
          input,
          token,
          runtime,
          activated: false,
          removeAbort: () => signal?.removeEventListener("abort", abort),
        };
        active = current;
        const failStart = () => removeActive(current).then(failed);
        try {
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) {
            abort();
            current.disposal ??= dispose(runtime);
            return current.disposal.then(() => undefined);
          }
          const startup = Effect.suspend(() => hooks.startup(input)).pipe(
            Effect.tapCause(logStartupFailure),
            Effect.withSpan("pi-cosmic-core.runtime.startup"),
          );
          return Promise.resolve(runtime.run(startup, signal)).then((value) => {
            if (!isCurrent()) return undefined;
            current.activated = true;
            invokeBestEffort(() => hooks.onActivated?.(input, token, value));
            return isCurrent() ? token : undefined;
          }, failStart);
        } catch {
          return failStart();
        }
      }),
    );
  };

  const run: PiSessionRuntimeSlot<Input, R, RuntimeError>["run"] = (effect, signal) => {
    const current = active;
    return current
      ? current.runtime.run(effect, signal)
      : Promise.reject(PiSessionRuntimeError.make({ operation: "run", message: "Pi session runtime is not active." }));
  };

  return {
    start,
    run,
    fork: (effect, signal) => active?.runtime.fork(effect, signal),
    shutdown,
    isActive: () => active?.activated === true,
    isCurrent: (token) => token === generation && active?.activated === true,
    captureAuthority: () => {
      const epoch = authorityEpoch;
      return () => epoch === authorityEpoch;
    },
  };
}
