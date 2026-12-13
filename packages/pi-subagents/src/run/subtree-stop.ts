import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { SubagentError } from "./errors.ts";
import { afterPendingReport, runLock, snapshotRun, type RunOwner, type RunTree, type RunAccess, type RunRecord } from "./internal.ts";
import type { SubagentControlExpectation, SubagentRunView } from "./model.ts";
import { forkInSession } from "./session-owned.ts";
import { descendantRunIds } from "./tree.ts";
import { requireControlExpectation } from "./control-admission.ts";

interface RunSubtreeStopDependencies extends RunOwner, RunTree, Pick<RunAccess, "requireRecord"> {
  readonly stopRun: (id: string) => Effect.Effect<SubagentRunView, SubagentError>;
}

export const subtreeStopper =
  (dependencies: RunSubtreeStopDependencies) =>
  (id: string, expected?: SubagentControlExpectation): Effect.Effect<SubagentRunView, SubagentError> => {
    const { ownerScope, withLock, records, requireRecord, stopRun } = dependencies;
    const pending = () => {
      const root = records.get(id);
      if (root?.reportPending) return root.reportPending;
      for (const child of descendantRunIds(records, id)) {
        const report = records.get(child)?.reportPending;
        if (report) return report;
      }
      return undefined;
    };
    return runLock(afterPendingReport(withLock, pending))
      .gen(function* () {
        const root = yield* requireRecord(id);
        yield* requireControlExpectation(root, expected);
        const ordered = Arr.flatMap([...descendantRunIds(records, id), root.view.id], (targetId): ReadonlyArray<RunRecord> => {
          const target = records.get(targetId);
          return target ? [target] : [];
        });
        const traversal = Effect.gen(function* () {
          const [stopped, failures] = yield* Effect.partition(ordered, (target) => stopRun(target.view.id));
          if (failures[0]) return yield* failures[0];
          return stopped.at(-1) ?? snapshotRun(root);
        }).pipe(
          Effect.ensuring(
            runLock(withLock).sync(() => {
              for (const target of ordered) target.subtreeStopClaims--;
            }),
          ),
        );

        // The traversal needs this lock. Only claim after the session accepts it,
        // then join outside the lock so admission waits remain cancellable.
        return yield* forkInSession(ownerScope, traversal).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              for (const target of ordered) {
                target.stoppedByParent = true;
                target.subtreeStopClaims++;
              }
            }),
          ),
          Effect.uninterruptible,
        );
      })
      .pipe(Effect.flatMap(Fiber.join));
  };
