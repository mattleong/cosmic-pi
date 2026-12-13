import * as Effect from "effect/Effect";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import * as Order from "effect/Order";
import { OPEN_WORKSPACE_STATUSES, reopenedWorkspaceRecord } from "../workspace/model.ts";
import type { WorkspaceRebase, WorkspaceRecord, WorkspaceError } from "../workspace/model.ts";
import { nodeFsPromises as fs } from "pi-cosmic-core/platform/node-builtins";
import * as Process from "./git-worktree-process.ts";
import * as Store from "./git-worktree-store.ts";
import * as Capture from "./git-capture.ts";
import { gitPath } from "./git-repository.ts";
import { removePreparation, withOutcome, type BeforeTreeRemoval } from "./git-worktree-trees.ts";

const refusable = (result: Process.GitResult) => result.code !== null && !result.cleanupUnconfirmed && !result.timedOut;

/**
 * Rebuilds the worker tree in place from a fresh capture of its source with the worker's changes reapplied by a three-way merge. A merge that can't run puts
 * the worker back and changes nothing; a later failure restores the worker from its capture.
 */
export const rebaseWorkspace = Effect.fn("GitWorktreeRebase.rebaseWorkspace")(function* (
  registry: string,
  record: WorkspaceRecord,
  beforeRemove?: BeforeTreeRemoval,
) {
  if (!OPEN_WORKSPACE_STATUSES.has(record.status)) return yield* Process.workspaceFailure("rebase", "Workspace cannot be rebuilt in its current state.");
  // The worker's included files stay as they are, even staged ones; no capture takes them.
  const included = record.includedPaths ?? [];
  const { repository } = record;
  const { workspaceId, artifactRoot: scratch } = record.handle;
  const worker = Store.worker(record);
  const capture = Capture.captureTree(worker, scratch, Capture.workerLeftOut, included);
  const current = yield* capture;
  const captured = yield* Capture.commitTree(repository, current.tree, record.baseline, "worker");
  yield* Capture.setWorkspaceRef(record, "rebase-worker", captured);
  const changedPaths = yield* Capture.changedPaths(repository, record.baseline, captured);
  const patch = changedPaths.length === 0 ? new Uint8Array() : yield* Capture.patchBytes(registry, record, captured, "rebase");
  const parent = yield* Capture.snapshotBaseline(record, "rebase");
  const rebuilt = reopenedWorkspaceRecord(record, parent);
  const setBaseline = (revision: string) => Capture.setWorkspaceRef(record, "baseline", revision);
  const reset = (revision: string) => Process.git(worker, ["reset", "-q", "--mixed", revision]);
  // A captured tree never holds included files. Unstage them first so reading the capture
  // leaves them untracked and untouched, both when rebuilding and when restoring.
  const resetCaptured = Effect.gen(function* () {
    yield* Capture.updatePaths(worker, "--force-remove", included);
    yield* Process.git(worker, ["read-tree", "--reset", "-u", captured]);
  });
  const refusal = (args: ReadonlyArray<string>, result: Process.GitResult) =>
    refusable(result) ? Process.applyConflict(result, changedPaths, "rebase") : Process.gitFailure(args, result);
  /**
   * Moves the worker from its captured files to the fresh baseline and reapplies the changes with a three-way merge against the real merge base, the old
   * baseline. Two-tree read-tree touches only tracked files and refuses to overwrite untracked or ignored ones, and `git apply --3way` exits nonzero both when
   * it leaves conflicts and when it can't apply at all; only the first leaves unmerged entries, and the second changes nothing, so the worker is moved back.
   */
  const rebuildWorker = Effect.gen(function* () {
    yield* resetCaptured;
    const move = ["read-tree", "-m", "-u", captured, parent];
    const moved = yield* Process.gitResult(worker, move);
    if (!Process.gitSucceeded(moved)) return yield* refusal(move, moved);
    if (patch.length === 0) return [];
    const args = ["apply", "--3way", "--binary", "--whitespace=nowarn", "-"];
    const result = yield* Process.gitResult(worker, args, { stdin: patch });
    if (Process.gitSucceeded(result)) return [];
    if (!refusable(result)) return yield* Process.gitFailure(args, result);
    const conflicted = yield* Capture.unmergedPaths(worker);
    if (conflicted.length > 0) return Arr.sort(conflicted, Order.String);
    yield* Process.git(worker, ["read-tree", "-m", "-u", parent, captured]);
    return yield* Process.applyConflict(result, changedPaths, "rebase");
  });

  const savedBaseline = Store.readWorkspaceRecord(registry, workspaceId).pipe(
    Effect.map((saved) => saved.baseline),
    Effect.orElseSucceed(() => undefined),
  );
  /**
   * Puts the worker back after rebuilding failed past the merge. A save that renamed the rebuilt record into place can still fail syncing its directory, so the
   * record is reread first: the worker is restored only once the record names the previous baseline again, and otherwise kept as rebuilt so the next freeze
   * can't revert parent edits against a baseline it doesn't hold.
   */
  const recoverWorker = Effect.fn("GitWorktreeRebase.recoverWorker")(function* (error: WorkspaceError) {
    const capturedAt = `${Capture.workspaceRef(record.handle.workspaceId, "rebase-worker")} (${captured}) in ${record.repository}`;
    let named = yield* savedBaseline;
    if (named !== record.baseline) {
      // Even a failed sync may have committed the rename. Only the read-back is authoritative.
      yield* Store.saveWorkspaceRecord(registry, record).pipe(Effect.result);
      named = yield* savedBaseline;
    }
    if (named !== record.baseline)
      return yield* withOutcome(
        error,
        named === parent
          ? `The workspace record already names the rebuilt worker tree and couldn't be put back, so the rebuilt tree was kept and is active; the previous captured files are at ${capturedAt}.`
          : `The workspace record couldn't be read back, so the worker tree was left as rebuilt; the previous captured files are at ${capturedAt}. Discard the workspace if it can't be inspected.`,
      );
    const restored = yield* resetCaptured.pipe(Effect.andThen(reset(record.baseline)), Effect.andThen(setBaseline(record.baseline)), Effect.result);
    if (Result.isFailure(restored))
      return yield* withOutcome(
        restored.failure.cleanupUnconfirmed ? restored.failure : error,
        `Restoring the worker tree failed; its captured files are at ${capturedAt}.`,
      );
    return yield* withOutcome(error, "The worker tree was restored from its captured files.");
  });

  // A refused merge puts the worker's files back; its index, staged entries included, is
  // restored from this copy.
  const index = yield* gitPath(worker, "index");
  const rebuild = Effect.fn("GitWorktreeRebase.rebuild")(
    function* (savedIndex: string) {
      const conflicted = yield* rebuildWorker.pipe(
        Effect.tapError((error) =>
          error.code === "workspace_rebase_refused" ? Process.workspaceIO("rebase", () => fs.copyFile(savedIndex, index)) : Effect.void,
        ),
      );
      // Like a fresh worker's, the index holds the baseline and the changes stay unstaged.
      yield* reset(parent);
      yield* setBaseline(parent);
      const provisioned = yield* capture;
      yield* Store.saveWorkspaceRecord(registry, { ...rebuilt, rebasedTree: provisioned.tree });
      return conflicted;
    },
    Effect.catchIf((error) => !error.cleanupUnconfirmed && error.code !== "workspace_rebase_refused", recoverWorker),
    Effect.uninterruptible,
  );
  // Wait for the copy before cleanup, but honor cancellation before starting the indivisible rebuild and recovery.
  const conflictedPaths = yield* Process.withWorkspaceScratch(scratch, "saved.index", (savedIndex) =>
    Process.workspaceIO("rebase", () => fs.copyFile(index, savedIndex)).pipe(Effect.uninterruptible, Effect.andThen(rebuild(savedIndex))),
  );
  // The rebuilt record has no preparation, so an earlier test tree is only clutter now; a Git
  // process whose cleanup is unconfirmed keeps it.
  const kept = record.preparation ? yield* removePreparation(registry, record, record.preparation.preparationId, beforeRemove) : undefined;
  if (kept?.cleanupUnconfirmed) return yield* withOutcome(kept, "The worker tree was rebuilt onto the parent's current files; its earlier test tree was kept.");
  return { reappliedPaths: changedPaths, conflictedPaths } satisfies WorkspaceRebase;
});
