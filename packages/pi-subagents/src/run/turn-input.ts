import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { runLock, type RunRecord, type WithRunLock } from "./internal.ts";

export type TurnInputGates = Readonly<ReturnType<typeof turnInputGates>>;

/** One signal per busy period. Waiters can leave without retaining a per-waiter reservation. */
export function turnInputGates(withLock: WithRunLock) {
  const locked = runLock(withLock);
  const inputs = new WeakMap<RunRecord, { count: number; readonly drained: Deferred.Deferred<void> }>();

  // Called under the registry lock. Only the admission's owner receives its release.
  const admitTurnInput = (record: RunRecord) => {
    const active = inputs.get(record) ?? { count: 0, drained: Deferred.makeUnsafe<void>() };
    if (active.count++ === 0) inputs.set(record, active);
    let released = false;
    return () =>
      locked.sync(() => {
        if (released) return;
        released = true;
        if (--active.count !== 0) return;
        inputs.delete(record);
        Deferred.doneUnsafe(active.drained, Effect.void);
      });
  };
  const pendingTurnInput = (record: RunRecord) => {
    const active = inputs.get(record);
    return active && Deferred.await(active.drained);
  };
  return { admitTurnInput, pendingTurnInput };
}
