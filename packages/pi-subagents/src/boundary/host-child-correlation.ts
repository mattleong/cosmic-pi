import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { ParentContactError } from "./local-pi-ipc.ts";

export const parentCorrelations = <A>() => {
  const waiters = new Map<string, Deferred.Deferred<A, ParentContactError>>();
  const deleteExact = (requestId: string, waiter: Deferred.Deferred<A, ParentContactError>) => {
    if (waiters.get(requestId) !== waiter) return false;
    waiters.delete(requestId);
    return true;
  };
  return {
    await: (
      requestId: string,
      send: Effect.Effect<void, ParentContactError>,
      cancel: () => void = () => undefined,
      cancelUnsent = true,
    ): Effect.Effect<A, ParentContactError> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const waiter = Deferred.makeUnsafe<A, ParentContactError>();
          waiters.set(requestId, waiter);
          return waiter;
        }),
        (waiter) => {
          // A reply or disconnect is authoritative even if Node's send callback is still pending.
          const answer = Deferred.await(waiter);
          const sent = send.pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (!cancelUnsent && error.delivery?.status === "not-sent") deleteExact(requestId, waiter);
              }),
            ),
            Effect.andThen(answer),
          );
          return Effect.raceFirst(sent, answer);
        },
        (waiter, exit) =>
          Effect.sync(() => {
            if (deleteExact(requestId, waiter) && Exit.isFailure(exit)) cancel();
          }),
      ),
    settle: (requestId: string, answer: Effect.Effect<A, ParentContactError>): boolean => {
      const waiter = waiters.get(requestId);
      if (!waiter) return false;
      waiters.delete(requestId);
      Deferred.doneUnsafe(waiter, answer);
      return true;
    },
    rejectAll: (message: string): void => {
      for (const waiter of waiters.values()) Deferred.doneUnsafe(waiter, Effect.fail(ParentContactError.make({ message })));
      waiters.clear();
    },
  };
};

const isParentContactError = Schema.is(ParentContactError);

export const parentContactRejection = <E>(error: E): Error | E => (isParentContactError(error) ? new Error(error.message) : error);
