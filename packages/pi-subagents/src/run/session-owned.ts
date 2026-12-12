import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import { SubagentRuntimeClosedError } from "./errors.ts";

/** A closing scope refuses new fibers: `forkIn` returns them interrupted, never started. */
export const isScopeClosed = (scope: Scope.Scope): boolean => Predicate.isTagged(scope.state, "Closed");

export const sessionClosed = () => SubagentRuntimeClosedError.make({ message: "Parent session shut down." });

type Restore = <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) => Effect.Effect<X, Y, Z>;

// Check retirement at the fork, under the caller's mask. Each caller owns its wait policy.
const forkInSession = <A, E, R>(owner: Scope.Scope, work: Effect.Effect<A, E, R>, wait: (fiber: Fiber.Fiber<A, E>) => Effect.Effect<A, E>) =>
  Effect.suspend<A, E | SubagentRuntimeClosedError, R>(() =>
    isScopeClosed(owner) ? Effect.fail(sessionClosed()) : Effect.forkIn(work, owner, { startImmediately: true }).pipe(Effect.flatMap(wait)),
  );

/**
 * Hands claimed work to the session scope and waits for it under `restore`, so a cancelled caller stops only its wait. Once the session is closing, the commit
 * never starts and the caller learns so; shutdown's leaf-first traversal reclaims whatever the claim left on its runs.
 */
export const commitSessionOwned = <A, E, R>(ownerScope: Scope.Scope, commit: Effect.Effect<A, E, R>, restore: Restore) =>
  forkInSession(ownerScope, commit, (fiber) => restore(Fiber.join(fiber)));

/**
 * Runs `work` in the session scope on its caller's behalf, so shutdown interrupts and joins it like other session-owned work, and its interruption reaches the
 * caller as the session closing. Unlike a commit, the work stays the caller's: a cancelled caller interrupts it and waits for it to end, so whatever the caller
 * holds for it outlasts it.
 */
export const runInSessionScope = <A, E, R>(ownerScope: Scope.Scope, work: Effect.Effect<A, E, R>): Effect.Effect<A, E | SubagentRuntimeClosedError, R> =>
  Effect.uninterruptibleMask((restore) =>
    forkInSession(ownerScope, work, (fiber) => restore(Fiber.join(fiber)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))),
  ).pipe(
    Effect.catchCauseIf(
      (cause) => isScopeClosed(ownerScope) && Cause.hasInterruptsOnly(cause),
      () => Effect.fail(sessionClosed()),
    ),
  );

export const runSessionOwned = <C, E2, R2, A, E, R>(
  ownerScope: Scope.Scope,
  claim: Effect.Effect<C, E2, R2>,
  commit: (claimed: C) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | E2 | SubagentRuntimeClosedError, R | R2> =>
  Effect.uninterruptibleMask((restore) => Effect.flatMap(claim, (claimed) => commitSessionOwned(ownerScope, commit(claimed), restore)));
