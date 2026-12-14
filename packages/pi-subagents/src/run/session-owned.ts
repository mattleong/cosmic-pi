import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import { SubagentRuntimeClosedError } from "./errors.ts";
import type { WithRunLock } from "./internal.ts";

/** A closing scope refuses new fibers: `forkIn` returns them interrupted, never started. */
export const isScopeClosed = (scope: Scope.Scope): boolean => Predicate.isTagged(scope.state, "Closed");

export const sessionClosed = () => SubagentRuntimeClosedError.make({ message: "Parent session shut down." });

/** Check the owner after waiting, before mutating any run, and again at the handoff. */
export const claimInSession =
  (owner: Scope.Scope) =>
  <A, E, R>(claim: Effect.Effect<A, E, R>) =>
    Effect.uninterruptible(
      Effect.suspend((): Effect.Effect<A, E | SubagentRuntimeClosedError, R> => (isScopeClosed(owner) ? Effect.fail(sessionClosed()) : claim)),
    );

export const forkInSession = <A, E, R>(owner: Scope.Scope, work: Effect.Effect<A, E, R>, options = { startImmediately: true }) =>
  Effect.suspend(() => (isScopeClosed(owner) ? Effect.fail(sessionClosed()) : Effect.forkIn(work, owner, options)));

/** The session owns the whole operation from the fork; only the join belongs to its caller. */
export const commitSessionOwned = <A, E, R>(ownerScope: Scope.Scope, commit: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.uninterruptible(forkInSession(ownerScope, commit)), Fiber.join);

/**
 * Runs `work` in the session scope on its caller's behalf, so shutdown interrupts and joins it like other session-owned work, and its interruption reaches the
 * caller as the session closing. Unlike a commit, the work stays the caller's: a cancelled caller interrupts it and waits for it to end, so whatever the caller
 * holds for it outlasts it.
 */
export const runInSessionScope = <A, E, R>(ownerScope: Scope.Scope, work: Effect.Effect<A, E, R>): Effect.Effect<A, E | SubagentRuntimeClosedError, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(forkInSession(ownerScope, work), (fiber) => restore(Fiber.join(fiber)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))),
  ).pipe(
    Effect.catchCauseIf(
      (cause) => isScopeClosed(ownerScope) && Cause.hasInterruptsOnly(cause),
      () => Effect.fail(sessionClosed()),
    ),
  );

/**
 * Wait for the run lock and any pending reports before masking the locked claim through its handoff. Join outside the lock: the worker may need the same permit
 * to finish.
 */
export const runSessionOwned = <C, E2, R2, A, E, R>(
  ownerScope: Scope.Scope,
  withLock: WithRunLock,
  claimLocked: Effect.Effect<C, E2, R2>,
  commit: (claimed: C) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | E2 | SubagentRuntimeClosedError, R | R2> =>
  withLock(
    claimLocked.pipe(
      Effect.flatMap((claimed) => forkInSession(ownerScope, commit(claimed), { startImmediately: false })),
      claimInSession(ownerScope),
    ),
  ).pipe(Effect.flatMap(Fiber.join));
