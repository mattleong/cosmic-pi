import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { makeSynchronousIngress } from "pi-cosmic-core/coordination/synchronous-ingress";
import type { ProjectionOwnership } from "../shared/projection-ownership";
import { installSyntaxRequests } from "./projection";

const INGRESS_CAPACITY = 32;
const CALLBACK_CAPACITY = 128;

type Operation = "initialize" | "language";
type SyntaxIngressHandlers = Record<Operation, (value: string) => Effect.Effect<void>>;
type SyntaxRequest = { operation: Operation; value: string; key: string; retired: Deferred.Deferred<void> };

const invokeHostInvalidation = (callback: (() => void) | undefined): void => invokeHostCallback(() => callback?.(), undefined);

export const acquireSyntaxIngress = Effect.fn("CodePreviewSyntax.acquireIngress")(function* (owner: ProjectionOwnership, handlers: SyntaxIngressHandlers) {
  const pendingRequests = new Map<string, (() => void)[]>();
  let generation = 0;
  let retired = yield* Deferred.make<void>();
  let retainedCallbacks = 0;
  let acceptingRequests = true;

  const invalidateRequest = (key: string): void => {
    const callbacks = pendingRequests.get(key);
    if (!callbacks) return;
    pendingRequests.delete(key);
    retainedCallbacks -= callbacks.length;
    for (const callback of callbacks) {
      if (!isCurrent()) break;
      invokeHostInvalidation(callback);
    }
  };

  const ingress = yield* makeSynchronousIngress<SyntaxRequest, never>({
    capacity: INGRESS_CAPACITY,
    overflow: "drop",
    handle: ({ operation, value, key, retired: signal }) =>
      (signal === retired ? Effect.raceFirst(handlers[operation](value), Deferred.await(signal)) : Effect.void).pipe(
        Effect.ensuring(Effect.sync(() => invalidateRequest(key))),
      ),
  });

  let overflowing = false;
  const invalidateOverflow = (invalidate: (() => void) | undefined): void => {
    if (overflowing) return;
    overflowing = true;
    invokeHostInvalidation(invalidate);
    overflowing = false;
  };

  const request = (operation: Operation) => (value: string, invalidate?: () => void) => {
    if (!acceptingRequests) return;
    const key = `${generation}:${operation}:${value}`;
    const pending = pendingRequests.get(key);
    if (!pending && pendingRequests.size >= INGRESS_CAPACITY) return invalidateOverflow(invalidate);
    const callbacks = pending ?? [];
    if (!pending) pendingRequests.set(key, callbacks);
    if (invalidate) {
      if (retainedCallbacks >= CALLBACK_CAPACITY) invalidateOverflow(invalidate);
      else {
        callbacks.push(invalidate);
        retainedCallbacks++;
      }
    }
    if (!pending && ingress.offer({ operation, value, key, retired }) !== "accepted") invalidateRequest(key);
  };

  const isCurrent = installSyntaxRequests(owner, { initialize: request("initialize"), language: request("language") });

  return {
    // The adapter, not this worker, owns any uncancellable grammar Promise.
    // Rotate before waking the worker so redraws can request the same language again.
    retireGeneration() {
      const previous = retired;
      generation++;
      retired = Deferred.makeUnsafe<void>();
      Deferred.doneUnsafe(previous, Effect.void);
    },
    shutdown: Effect.sync(() => {
      acceptingRequests = false;
      pendingRequests.clear();
    }).pipe(Effect.andThen(ingress.shutdown)),
  };
});
