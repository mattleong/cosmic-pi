import * as Effect from "effect/Effect";
import { afterPendingReport, beginCleanup, type RunTree } from "./internal.ts";
import type { RunRecordCleanup } from "./record-cleanup.ts";
import { sessionClosed } from "./session-owned.ts";
import { leafFirst } from "./tree.ts";

interface RunShutdownDependencies extends RunTree {
  readonly cleanup: RunRecordCleanup;
}

export const closeRunsLeafFirst = (dependencies: RunShutdownDependencies): Effect.Effect<void> => {
  const { records, withLock, cleanup } = dependencies;
  return Effect.forEach(
    leafFirst(records.values()),
    (record) =>
      // Fibers in the record's still-open scope may be mid-transition, so stop under the lock.
      afterPendingReport(
        withLock,
        () => record.reportPending,
      )(
        Effect.sync(() => {
          record.stoppedByParent = true;
          record.process?.cancelPending(sessionClosed());
          beginCleanup(record);
        }),
      ).pipe(
        Effect.andThen(cleanup.closeRecordScope(record)),
        // Reclaim checks cleanup and records its own failure evidence. A broken driver must not skip the next backend.
        Effect.andThen(cleanup.reclaimRecordRunState(record).pipe(Effect.ignoreCause)),
      ),
    { concurrency: 1, discard: true },
  );
};
