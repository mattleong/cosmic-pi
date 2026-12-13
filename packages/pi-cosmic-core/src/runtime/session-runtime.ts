import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { invokeBestEffort, invokeHostCallback } from "../host/session.ts";
import type { PiApi } from "./pi-api.ts";
import type { PiManagedRuntime } from "./runtime.ts";

declare const PiSessionRuntimeSlotRuntimeError: unique symbol;

export class PiSessionRuntimeError extends Schema.TaggedError<PiSessionRuntimeError, { readonly brand: unique symbol }>()("PiSessionRuntimeError", {
  operation: Schema.String,
  message: Schema.String,
}) {}

interface PiSessionRuntimeHooks<Input, R, StartupError, RuntimeError, StartupValue = void> {
  readonly makeRuntime: (input: Input, isCurrent: () => boolean) => PiManagedRuntime<R, RuntimeError>;
  readonly startup: (input: Input, isCurrent: () => boolean) => Effect.Effect<StartupValue, StartupError, PiApi | R>;
  readonly onActivated?: (input: Input, session: PiSessionHandle<R, RuntimeError>, value: StartupValue) => void;
  readonly onDeactivated?: (input: Input, token: number) => void;
  readonly onDisposeFailure?: (failure: "rejection" | "throw") => void;
  readonly onStartFailure?: (input: Input, token: number) => void;
}

/** Retain this handle, not the mutable slot, in session-owned callbacks. */
export interface PiSessionHandle<R, RuntimeError = unknown> {
  readonly token: number;
  readonly isCurrent: () => boolean;
  readonly run: PiManagedRuntime<R, RuntimeError>["run"];
  readonly fork: <A, E>(effect: Effect.Effect<A, E, PiApi | R>, signal?: AbortSignal) => Fiber.Fiber<A, E | RuntimeError> | undefined;
  readonly publish: (callback: () => void) => boolean;
}

export interface PiSessionRuntimeSlot<Input, R, RuntimeError = unknown> {
  readonly current: () => PiSessionHandle<R, RuntimeError> | undefined;
  readonly [PiSessionRuntimeSlotRuntimeError]?: Types.Covariant<RuntimeError>;
  readonly start: (input: Input, signal?: AbortSignal) => Promise<number | undefined>;
  readonly run: PiSessionHandle<R, RuntimeError>["run"];
  readonly fork: PiSessionHandle<R, RuntimeError>["fork"];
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
  session?: PiSessionHandle<R, RuntimeError>;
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

const inactive = () => Promise.reject(PiSessionRuntimeError.make({ operation: "run", message: "Pi session runtime is not active." }));

function sessionHandle<R, RuntimeError>(token: number, runtime: PiManagedRuntime<R, RuntimeError>, isCurrent: () => boolean): PiSessionHandle<R, RuntimeError> {
  return {
    token,
    isCurrent,
    run: (effect, signal) => (isCurrent() ? runtime.run(effect, signal) : inactive()),
    fork: (effect, signal) => (isCurrent() ? runtime.fork(effect, signal) : undefined),
    publish: (callback) => {
      if (!isCurrent()) return false;
      callback();
      return true;
    },
  };
}

export function makePiSessionRuntimeSlot<Input, R, StartupError = unknown, RuntimeError = unknown, StartupValue = void>(
  hooks: PiSessionRuntimeHooks<Input, R, StartupError, RuntimeError, StartupValue>,
): PiSessionRuntimeSlot<Input, R, RuntimeError> {
  let generation = 0;
  let authorityEpoch = 0;
  let active: Active<Input, R, RuntimeError> | undefined;
  let transition: Promise<unknown> = Promise.resolve();

  const dispose = (runtime: PiManagedRuntime<R, RuntimeError>): Promise<void> =>
    Promise.resolve().then(() => {
      try {
        return runtime.dispose().catch(() => invokeBestEffort(() => hooks.onDisposeFailure?.("rejection")));
      } catch {
        return invokeBestEffort(() => hooks.onDisposeFailure?.("throw"));
      }
    });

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

  const replace = <A>(operation: () => A | Promise<A>): Promise<A> => {
    // Reserve the transition before deactivation can re-enter the host and start another session.
    const result = transition.then(() => removal).then(operation);
    transition = result.catch(() => undefined);
    const removal = removeActive();
    return result;
  };

  const shutdown = () => {
    ++generation;
    authorityEpoch++;
    return replace(() => undefined);
  };

  const start = (input: Input, signal?: AbortSignal) => {
    const token = ++generation;
    authorityEpoch++;
    const failed = () => {
      if (token === generation) invokeBestEffort(() => hooks.onStartFailure?.(input, token));
      return undefined;
    };
    return replace(() => {
      if (token !== generation) return undefined;
      const epoch = authorityEpoch;
      const isCurrent = () => epoch === authorityEpoch;
      const runtime = invokeHostCallback(() => hooks.makeRuntime(input, isCurrent), undefined);
      if (!runtime) {
        if (isCurrent()) authorityEpoch++;
        return failed();
      }

      if (!isCurrent()) return dispose(runtime).then(() => undefined);
      const abort = () => {
        if (isCurrent()) shutdown().catch(() => undefined);
      };
      const current: Active<Input, R, RuntimeError> = { input, token, runtime, removeAbort: () => signal?.removeEventListener("abort", abort) };
      active = current;
      const failStart = () => removeActive(current).then(failed);
      try {
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) {
          abort();
          current.disposal ??= dispose(runtime);
          return current.disposal.then(() => undefined);
        }
        const startup = Effect.suspend(() => (isCurrent() ? hooks.startup(input, isCurrent) : Effect.interrupt)).pipe(
          Effect.tapCause(logStartupFailure),
          Effect.withSpan("pi-cosmic-core.runtime.startup"),
        );
        return Promise.resolve(runtime.run(startup, signal)).then((value) => {
          if (!isCurrent()) return undefined;
          const session = sessionHandle(token, runtime, isCurrent);
          current.session = session;
          invokeBestEffort(() => hooks.onActivated?.(input, session, value));
          return isCurrent() ? token : undefined;
        }, failStart);
      } catch {
        return failStart();
      }
    });
  };

  return {
    start,
    current: () => active?.session,
    run: (effect, signal) => active?.session?.run(effect, signal) ?? inactive(),
    fork: (effect, signal) => active?.session?.fork(effect, signal),
    shutdown,
    isActive: () => active?.session !== undefined,
    isCurrent: (token) => token === active?.session?.token,
    captureAuthority: () => {
      const epoch = authorityEpoch;
      return () => epoch === authorityEpoch;
    },
  };
}
