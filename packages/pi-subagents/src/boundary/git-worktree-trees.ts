import * as Effect from "effect/Effect";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { SafeFile } from "pi-cosmic-core";
import { WorkspaceError, type WorkspaceRecord } from "../workspace/model.ts";
import { nodeFsPromises as fs, nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import { copyIncludedFiles } from "./git-worktree-include.ts";
import * as Process from "./git-worktree-process.ts";
import { prepared, workspaceDirectory } from "./git-worktree-store.ts";
import type { WorktreeHook } from "../config/schema.ts";
import { runWorktreeHook, type WorktreeHookInput } from "./worktree-hook.ts";

/** Runs before the engine removes one of a workspace's trees; a failure keeps the tree. */
export type BeforeTreeRemoval = (record: WorkspaceRecord, tree: string) => Effect.Effect<void, WorkspaceError, SafeFile>;

export const runHooks = (
  hooks: ReadonlyArray<WorktreeHook>,
  event: WorktreeHookInput["event"],
  { workspaceId, sourceCwd }: WorkspaceRecord["handle"],
  tree: string,
  runId?: string,
) =>
  Effect.forEach(
    hooks,
    (hook) => {
      const kind = path.basename(tree) === "worker" ? "worker" : "prepare";
      const run = runWorktreeHook(hook, { event, workspaceId, sourceCwd, worktreePath: tree, kind, runId });
      return event === "WorktreeCreate"
        ? run.pipe(Effect.mapError((error) => Process.workspaceFailure("hook", error.message)))
        : run.pipe(
            Effect.catch(() => Effect.logWarning("WorktreeRemove hook failed. The tree is removed anyway.").pipe(Effect.annotateLogs({ workspaceId, kind }))),
          );
    },
    { discard: true },
  );

/**
 * Runs the WorktreeRemove hooks, best effort, in each present tree before its removal. A hook that fails, times out, or leaves processes its runner couldn't
 * confirm stopped is a logged warning, and the tree is removed anyway. Callers already hold the checkout's store lock.
 */
export const worktreeRemoveHooks = (hooks: ReadonlyArray<WorktreeHook>): BeforeTreeRemoval | undefined =>
  hooks.length === 0
    ? undefined
    : (record, tree) =>
        Effect.gen(function* () {
          const present = yield* Process.workspaceIOIfPresent("discard", () => fs.lstat(tree));
          if (!present?.isDirectory()) return undefined;
          return yield* runHooks(hooks, "WorktreeRemove", record.handle, tree);
        });

/** Adds a locked, detached worktree with normal checkout filters but no Git hooks. The lock reason identifies the workspace in `git worktree list`. */
export const addWorkspaceTree = Effect.fn("GitWorktreeTrees.addWorkspaceTree")(function* (
  record: WorkspaceRecord,
  tree: string,
  commit: string,
  included: ReadonlyArray<string> = record.includedPaths ?? [],
) {
  yield* Process.git(record.handle.sourceRoot, ["worktree", "add", "--detach", tree, commit], { timeoutMillis: Process.CHECKOUT_TIMEOUT_MILLIS });
  // Locked separately (Git 2.31 has no `add --lock --reason`), so gc never prunes it.
  yield* Process.repositoryGit(record.repository, ["worktree", "lock", "--reason", `pi-subagents workspace ${record.handle.workspaceId}`, tree]);
  // Both new workers and proposed test trees use the parent's current copies.
  const operation = path.basename(tree) === "worker" ? "create" : "prepare";
  return yield* copyIncludedFiles(operation, record.handle.sourceRoot, tree, included);
});

/** The repository's linked worktrees inside the workspace's private directory. */
export const listedWorkspaceTrees = Effect.fn("GitWorktreeTrees.listedWorkspaceTrees")(function* (registry: string, record: WorkspaceRecord) {
  const artifact = workspaceDirectory(registry, record.handle.workspaceId);
  const output = yield* Process.repositoryGit(record.repository, ["worktree", "list", "--porcelain"]);
  const trees = new Map<string, boolean>();
  for (const block of Str.split(output, "\n\n")) {
    const lines = Str.split(block, "\n");
    const entry = lines.find(Str.startsWith("worktree "));
    if (!entry) continue;
    const tree = Fn.pipe(entry, Str.slice("worktree ".length));
    if (!Fn.pipe(tree, Str.startsWith(`${artifact}${path.sep}`)) || trees.has(tree)) continue;
    const locked = Arr.some(lines, (line) => /^locked(?: |$)/u.test(line));
    trees.set(tree, locked);
  }
  return trees;
});

/**
 * Removes one linked worktree and Git's entry for it, even when its directory is already gone; a directory Git doesn't list, such as one a failed add left, is
 * deleted. Never prunes: that would also drop the user's own entries whose directories are missing.
 */
export const removeWorkspaceTree = Effect.fn("GitWorktreeTrees.removeWorkspaceTree")(function* (
  registry: string,
  record: WorkspaceRecord,
  tree: string,
  listed?: ReadonlyMap<string, boolean>,
) {
  const locked = (listed ?? (yield* listedWorkspaceTrees(registry, record))).get(tree);
  const present = yield* Process.workspaceIOIfPresent("discard", () => fs.lstat(tree));
  if (locked) yield* Process.repositoryGit(record.repository, ["worktree", "unlock", tree]);
  if (present) yield* Process.checkDirectory(tree);
  if (locked !== undefined) return yield* Process.repositoryGit(record.repository, ["worktree", "remove", "--force", tree]);
  if (present) yield* Process.workspaceIO("discard", () => fs.rm(tree, { recursive: true, force: true }));
  return "";
});

/**
 * Best effort: a tree that can't be removed stays for integrate or discard to clean up. A failing `beforeRemove` keeps it too. Returns the failure that kept
 * the tree, or undefined once it is gone.
 */
export const removePreparation = (
  registry: string,
  record: WorkspaceRecord,
  preparationId: string,
  beforeRemove?: BeforeTreeRemoval,
): Effect.Effect<WorkspaceError | undefined, never, SafeFile> => {
  const tree = prepared(record, preparationId);
  // Withdrawal or rebase has already committed. Even under the withdrawal mask, cancellation
  // can skip or stop optional hooks; once Git starts unlocking the tree, finish its removal.
  return (beforeRemove ? Effect.interruptible(beforeRemove(record, tree)) : Effect.void).pipe(
    Effect.andThen(removeWorkspaceTree(registry, record, tree)),
    Effect.as(undefined),
    Effect.catchTag("WorkspaceError", (error) =>
      Process.workspaceWarning("Failed preparation tree remains on disk.", error).pipe(
        Effect.annotateLogs("workspaceId", record.handle.workspaceId),
        Effect.as(error),
      ),
    ),
    Effect.uninterruptible,
  );
};

// Failure messages don't say what happened to a partial workspace or rebuilt tree; callers add it.
export const withOutcome = (error: WorkspaceError, outcome: string) =>
  WorkspaceError.make({
    operation: error.operation,
    message: error.message,
    ...(error.code !== undefined && { code: error.code }),
    ...(error.remedy !== undefined && { remedy: error.remedy }),
    ...(error.cleanupUnconfirmed && { cleanupUnconfirmed: true }),
    detail: error.detail === undefined ? outcome : `${error.detail}\n${outcome}`,
  });
