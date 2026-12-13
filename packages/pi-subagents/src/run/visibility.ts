import * as Arr from "effect/Array";
import type * as Effect from "effect/Effect";
import { callerNotRegistered, runNotFound, type InvalidSubagentRequestError, type SubagentNotFoundError } from "./errors.ts";
import { runLock, type RunTree, type RunSnapshotSource } from "./internal.ts";
import type { SubagentRunView } from "./model.ts";
import { sortRuns } from "./projection.ts";
import { isRunInSubtree, projectRunTree } from "./tree.ts";

export function visibilityOperations(dependencies: RunTree<RunSnapshotSource>) {
  const { records, withLock } = dependencies;
  const locked = runLock(withLock);
  const visibleList = (callerRunId: string): Effect.Effect<ReadonlyArray<SubagentRunView>> =>
    locked.sync(() => sortRuns(Arr.filter(projectRunTree(records), (run) => isRunInSubtree(records, callerRunId, run.id))));
  const authorizeTargets = (callerRunId: string, ids: ReadonlyArray<string>): Effect.Effect<void, InvalidSubagentRequestError | SubagentNotFoundError> =>
    locked.gen(function* () {
      if (!records.has(callerRunId)) return yield* callerNotRegistered(callerRunId);
      for (const id of ids) if (!isRunInSubtree(records, callerRunId, id)) return yield* runNotFound(id);
      return undefined;
    });
  return { visibleList, authorizeTargets };
}
