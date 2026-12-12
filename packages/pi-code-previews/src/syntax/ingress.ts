import * as Effect from "effect/Effect";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { makeSynchronousIngress } from "pi-cosmic-core/coordination/synchronous-ingress";
import type { ProjectionOwnership } from "../shared/projection-ownership";
import { installSyntaxRequests } from "./projection";

const INGRESS_CAPACITY = 32;
const CALLBACK_CAPACITY = 128;

type Operation = "initialize" | "language";
type SyntaxIngressHandlers = Record<Operation, (value: string) => Effect.Effect<void>>;
type SyntaxRequest = { operation: Operation; value: string; key: string };

const invokeHostInvalidation = (callback: (() => void) | undefined): void => invokeHostCallback(() => callback?.(), undefined);

export const acquireSyntaxIngress = Effect.fn("CodePreviewSyntax.acquireIngress")(function* (owner: ProjectionOwnership, handlers: SyntaxIngressHandlers) {
  const pendingRequests = new Map<string, (() => void)[]>();
  let retainedCallbacks = 0;
  let acceptingRequests = true;

  const invalidateRequest = (key: string): void => {
    const callbacks = pendingRequests.get(key);
    if (!callbacks) return;
    pendingRequests.delete(key);
    retainedCallbacks -= callbacks.length;
    for (const callback of callbacks) invokeHostInvalidation(callback);
  };
  const flushPendingCallbacks = Effect.sync(() => {
    for (const key of pendingRequests.keys()) invalidateRequest(key);
  });

  const ingress = yield* makeSynchronousIngress<SyntaxRequest, never>({
    capacity: INGRESS_CAPACITY,
    overflow: "drop",
    handle: ({ operation, value, key }) => handlers[operation](value).pipe(Effect.ensuring(Effect.sync(() => invalidateRequest(key)))),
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
    const key = `${operation}:${value}`;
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
    if (!pending && ingress.offer({ operation, value, key }) !== "accepted") invalidateRequest(key);
  };

  installSyntaxRequests(owner, { initialize: request("initialize"), language: request("language") });

  return {
    shutdown: Effect.sync(() => {
      acceptingRequests = false;
    }).pipe(Effect.andThen(ingress.shutdown), Effect.andThen(flushPendingCallbacks)),
  };
});
