import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { nodeFsPromises as fs, nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import { hasControlCharacter } from "pi-cosmic-core/security";
import type { WorktreeHook } from "../config/schema.ts";
import * as Model from "../workspace/model.ts";
import { canonicalizeWriterDirectory } from "./writer-lease.ts";
import { homeDisplayPath } from "../ui/display-path.ts";
import * as Process from "./git-worktree-process.ts";
import { supportedGitInstallation } from "./git-installation.ts";
import { inspectSource, refuseHiddenLocalEdits, sourceIdentity } from "./git-repository.ts";
import * as Capture from "./git-capture.ts";
import * as Include from "./git-worktree-include.ts";
import { rebaseWorkspace } from "./git-worktree-rebase.ts";
import * as Trees from "./git-worktree-trees.ts";
import * as Store from "./git-worktree-store.ts";
import { recoveryOperations, removeWorkspaceTrees, discardRecord } from "./git-worktree-recovery.ts";
import * as Integration from "./git-worktree-integration.ts";

const { worker, prepared, saveWorkspaceRecord } = Store;

// Files may already hold the proposal, so the record stays mid-integration for discard to undo.
const stoppedMidIntegration = (error: Model.WorkspaceError) =>
  Trees.withOutcome(error, "The parent checkout may hold part of the proposal; the workspace stays mid-integration. Discard it to put the touched files back.");

interface CreateWorkspaceInput {
  readonly sourceCwd: string;
  readonly ownerId: string;
  readonly launch?: Model.WorkspaceLaunch | undefined;
  readonly onAcquired?: Model.WorkspaceAcquired | undefined;
}

const withinTree = (tree: string, target: string) => target === tree || Fn.pipe(target, Str.startsWith(`${tree}${path.sep}`));

/** Serializes this process's workspace operations; WorktreeCreate hooks release it while they run. */
type WorkspaceOperationGate = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

const revision = (record: Model.WorkspaceRecord, id: string) => {
  const current = record.revision;
  return current?.revisionId === id ? Effect.succeed(current) : Effect.fail(Process.workspaceFailure("revision", "Reviewed revision is stale or unknown."));
};

// The parent's captured files with the patch applied, as Git objects: the patch meets the
// repository's form of each file, whatever filters and line endings checkouts use. Plumbing
// runs against a temporary index in the workspace's directory, never the real one.
const combinedTree = (record: Model.WorkspaceRecord, parent: string, patch: Uint8Array, changed: ReadonlyArray<string>) =>
  Capture.withScratchIndex(record.handle.artifactRoot, (environment) =>
    Effect.gen(function* () {
      const { repository } = record;
      yield* Process.repositoryGit(repository, ["read-tree", parent], { environment });
      if (patch.length > 0) {
        const options = { environment, stdin: patch };
        const checkArgs = ["apply", "--cached", "--check", "--whitespace=nowarn", "-"];
        const check = yield* Process.repositoryGitResult(repository, checkArgs, options);
        if (!Process.gitSucceeded(check))
          return yield* check.code !== null && !check.cleanupUnconfirmed ? Process.applyConflict(check, changed) : Process.gitFailure(checkArgs, check);
        const apply = ["apply", "--cached", "--whitespace=nowarn", "-"];
        yield* Process.repositoryGit(repository, apply, options);
      }
      return yield* Process.repositoryGit(repository, ["write-tree"], { environment }).pipe(Effect.flatMap(Process.oid));
    }),
  );
// Symlinks are refused below the agent directory, not in the path that leads to it: ~/.pi is often
// a symlink, and macOS reaches /tmp and /var through one.
export const workspaceRegistry = (agentDirectory: string) =>
  Effect.promise(() => fs.realpath(agentDirectory).catch(() => path.resolve(agentDirectory))).pipe(Effect.map((root) => path.join(root, "subagent-worktrees")));

/**
 * The engine for `registry` (see workspaceRegistry); CrossProcessLock must use its lock directory. The caller serializes every operation with `gate` except
 * WorktreeCreate hooks, which take it for each phase. `worktreeRemove` hooks run before every removal of a tree a workspace handed out.
 */
export const gitWorkspaceEngine = Effect.fn("GitWorkspaceEngine.make")(function* (
  registry: string,
  gate: WorkspaceOperationGate,
  options: { readonly worktreeRemove?: ReadonlyArray<WorktreeHook> | undefined } = {},
) {
  const session = yield* Store.workspaceSession(registry);
  const { checked, settled, locked, lockedSource, owned, ownerPresence } = session;
  const beforeRemove = Trees.worktreeRemoveHooks(options.worktreeRemove ?? []);
  const createInternal = Effect.fn("GitWorkspaceEngine.createInternal")(function* (
    input: CreateWorkspaceInput,
    source: Effect.Success<ReturnType<typeof inspectSource>>,
  ) {
    if (withinTree(source.sourceRoot, registry)) return yield* Process.workspaceFailure("create", "Private workspaces must be outside the source checkout.");
    const workspaceId = yield* Store.newWorkspaceId;
    const dir = Store.workspaceDirectory(registry, workspaceId);
    const handle: Model.WorkspaceHandle = {
      workspaceId,
      ownerId: input.ownerId,
      sourceCwd: source.sourceCwd,
      sourceRoot: source.sourceRoot,
      artifactRoot: dir,
      cwd: path.join(dir, "worker", source.subdirectory),
    };
    let record: Model.WorkspaceRecord = {
      version: 2,
      handle,
      repository: source.repository,
      status: "creating",
      baseline: "",
      ownerLease: yield* ownerPresence,
      lastChangedAt: yield* Clock.currentTimeMillis,
      ...(input.launch && { launch: input.launch }),
    };
    yield* Effect.gen(function* () {
      yield* Process.workspaceIO("create", () => fs.mkdir(dir, { mode: 0o700 }));
      yield* Process.syncWorkspaceDirectory(registry);
      yield* saveWorkspaceRecord(registry, record);
    }).pipe(Effect.uninterruptible);
    // A create that fails or is interrupted before it is acquired removes what it made,
    // including its worktree entry and refs in the user's repository, unless a Git process's
    // cleanup is uncertain. A crash leaves the creating record for collection.
    let handedOver = false;
    const removeCreated = Effect.gen(function* () {
      yield* removeWorkspaceTrees(registry, record);
      yield* Process.workspaceIO("create-cleanup", () => fs.rm(dir, { recursive: true, force: true }));
    }).pipe(Effect.uninterruptible);
    return yield* Effect.gen(function* () {
      const { sourceRoot, repository } = source;
      const baseline = yield* Capture.snapshotBaseline(record, "create");
      // Matched before checkout, so too many matches refuse before it.
      const included = yield* Include.matchIncludedFiles(sourceRoot, repository, baseline);
      yield* Capture.setWorkspaceRef(record, "baseline", baseline);
      record = { ...record, baseline };
      yield* saveWorkspaceRecord(registry, record);
      const includedPaths = yield* Trees.addWorkspaceTree(record, worker(record), baseline, included);
      if (includedPaths.length > 0) record = { ...record, includedPaths };
      yield* Process.checkDirectory(handle.cwd);
      const ready: Model.WorkspaceHandle = {
        ...handle,
        writerCwd: yield* canonicalizeWriterDirectory(handle.cwd).pipe(Effect.mapError((error) => Process.workspaceFailure("create", error.message))),
      };
      yield* saveWorkspaceRecord(registry, { ...record, handle: ready, status: "active" }, () => {
        handedOver = true;
        owned.add(workspaceId);
        input.onAcquired?.(ready);
      });
      return ready;
    }).pipe(
      Effect.catchIf(
        (error) => !error.cleanupUnconfirmed,
        (error) =>
          Effect.isSuccess(removeCreated).pipe(
            Effect.flatMap((removed) =>
              Trees.withOutcome(error, removed ? "The partial workspace was removed." : `The partial workspace remains at ${homeDisplayPath(dir)}.`),
            ),
          ),
      ),
      Effect.onInterrupt(() =>
        handedOver
          ? Effect.void
          : removeCreated.pipe(Effect.catch((error) => Effect.logWarning(`Interrupted workspace creation left ${dir}: ${error.message}`))),
      ),
    );
  });

  const create = Effect.fn("GitWorkspaceEngine.create")(function* (input: CreateWorkspaceInput) {
    yield* supportedGitInstallation;
    if (hasControlCharacter(registry))
      return yield* Process.workspaceRefusal("create", "The agent directory path can't hold workspaces.", {
        path: registry,
        rule: "workspace paths must not contain control characters such as newlines",
        remedy: "Move the Pi agent directory to a path without control characters.",
      });
    const resolved = yield* Process.workspaceIO("source", () => fs.realpath(input.sourceCwd));
    if (withinTree(registry, resolved))
      return yield* Process.workspaceRefusal("create", "The session directory is inside private workspace storage.", {
        path: resolved,
        rule: "a workspace snapshots a real checkout, never another workspace's tree",
        remedy: "Start the writer from the real checkout.",
      });
    const source = yield* inspectSource(input.sourceCwd);
    yield* Store.initializeWorkspaceStore(registry);
    return yield* lockedSource(source.sourceRoot, createInternal(input, source));
  });
  const freeze = Effect.fn("GitWorkspaceEngine.freeze")(function* (target: Model.WorkspaceSettledTarget) {
    const record = yield* settled(target);
    if (record.status !== "active") return yield* Process.workspaceFailure("freeze", "Only active workspaces may be frozen; revise explicitly first.");
    return (yield* Capture.freezeRecord(registry, record)).revision;
  }, locked);
  const prepare = Effect.fn("GitWorkspaceEngine.prepare")(function* (target: Model.WorkspacePreparationTarget) {
    const record = yield* checked(target);
    const reviewed = yield* revision(record, target.revisionId);
    if (record.status !== "frozen" && record.status !== "prepared") return yield* Process.workspaceFailure("prepare", "Workspace is not awaiting integration.");
    const selected = reviewed.changedPaths;
    const { repository } = record;
    const { sourceRoot } = record.handle;
    yield* refuseHiddenLocalEdits(sourceRoot, "prepare", selected);
    const workerTree = yield* Capture.captureWorker(record);
    if (workerTree.tree !== (yield* Capture.treeOf(repository, target.revisionId)))
      return yield* Process.workspaceFailure("prepare", "Worker changed after review; freeze a new revision.");
    const identity = yield* sourceIdentity(sourceRoot);
    const parent = yield* Capture.captureSource(record);
    const parentCommit = yield* Capture.commitTree(repository, parent.tree, identity.commit, "parent");
    const parentEntries = yield* Capture.treeEntries(repository, parentCommit);
    if (Arr.some(selected, (name) => Capture.isSubmodule(parentEntries.get(name) ?? "")))
      return yield* Process.workspaceFailure("prepare", "A changed path is now a source submodule; integration refused.");
    const patch = yield* Store.readRevisionDiff(registry, target.workspaceId);
    const combined = yield* combinedTree(record, parentCommit, patch, selected);
    const preparedCommit = yield* Capture.commitTree(repository, combined, parentCommit, "prepared");
    yield* Capture.setWorkspaceRef(record, "prepared", preparedCommit);
    const preparationId = yield* Store.newWorkspaceId;
    const preparedRoot = prepared(record, preparationId);
    // A failed preparation never becomes integrable, so its copy of the source goes too; a
    // Git process whose cleanup is uncertain keeps the tree for manual recovery.
    let committed = false;
    // Only trees a workspace handed out run WorktreeRemove; create and prepare roll back
    // their own half-made trees silently.
    const removeUnhanded = Trees.removePreparation(registry, record, preparationId).pipe(Effect.asVoid);
    return yield* Effect.gen(function* () {
      yield* Trees.addWorkspaceTree(record, preparedRoot, preparedCommit);
      const result = { preparationId, revisionId: target.revisionId, cwd: path.join(preparedRoot, Store.workspaceSubdirectory(record)) };
      yield* Process.checkDirectory(result.cwd);
      yield* saveWorkspaceRecord(
        registry,
        {
          ...record,
          status: "prepared",
          preparation: result,
          parentTree: parent.tree,
          preparedTree: combined,
          sourceHead: identity.head,
          sourceIndex: identity.index,
        },
        () => {
          committed = true;
        },
      );
      return result;
    }).pipe(
      Effect.catchIf(
        (error) => !error.cleanupUnconfirmed,
        (error) => removeUnhanded.pipe(Effect.andThen(Effect.fail(error))),
      ),
      Effect.onInterrupt(() => (committed ? Effect.void : removeUnhanded)),
    );
  }, locked);

  const integrate = Effect.fn("GitWorkspaceEngine.integrate")(function* (target: Model.WorkspaceIntegrationTarget) {
    const record = yield* settled(target);
    const reviewed = yield* revision(record, target.revisionId);
    const preparation = record.preparation;
    if (
      record.status !== "prepared" ||
      preparation === undefined ||
      preparation.preparationId !== target.preparationId ||
      !Store.validWorkspaceId(target.preparationId)
    )
      return yield* Process.workspaceFailure("integrate", "Tested preparation is stale or unknown.");
    const { repository } = record;
    const { sourceRoot } = record.handle;
    // Rechecked here, since a bit set after preparation hides edits made since.
    const selected = reviewed.changedPaths;
    yield* refuseHiddenLocalEdits(sourceRoot, "integrate", selected);
    const reviewedTree = yield* Capture.treeOf(repository, target.revisionId);
    const workerTree = yield* Capture.captureWorker(record);
    const preparedRoot = prepared(record, target.preparationId);
    const preparedCapture = yield* Capture.captureWorker(record, preparedRoot, record.preparedTree ?? record.baseline);
    const before = yield* Capture.captureSource(record);
    const identity = yield* sourceIdentity(sourceRoot);
    const { parentTree, preparedTree } = record;
    if (
      workerTree.tree !== reviewedTree ||
      preparedTree === undefined ||
      preparedCapture.tree !== preparedTree ||
      parentTree === undefined ||
      identity.head !== record.sourceHead ||
      identity.index !== record.sourceIndex
    )
      return yield* Process.workspaceFailure("integrate", "Worker, test tree, source branch or index changed; review and test again.");
    // Parent edits to files the proposal doesn't touch are kept as they are; edits to a touched
    // file would be overwritten or merged untested, so they refuse.
    const drifted = before.tree === parentTree ? [] : yield* Capture.changedPaths(repository, parentTree, before.tree);
    const touched = new Set(selected);
    const touchedDrift = Arr.filter(drifted, (name) => touched.has(name));
    if (touchedDrift.length > 0) return yield* Integration.touchedParentDrift(touchedDrift);
    const untouchedDriftPaths = Arr.filter(drifted, (name) => !touched.has(name));
    // Only what the tested tree changes in the parent's files is written, through a scratch
    // index, so untouched parent edits and the parent's index stay as they are.
    const changes = yield* Capture.changedEntries(repository, parentTree, preparedTree);
    yield* Integration.refuseUntestedTargets(sourceRoot, changes);
    yield* saveWorkspaceRecord(registry, { ...record, status: "integrating" });
    const integrated: Model.WorkspaceRecord = { ...record, status: "integrated" };
    yield* Integration.writeChanges(record, preparedTree, changes).pipe(
      Effect.andThen(saveWorkspaceRecord(registry, integrated)),
      Effect.mapError(stoppedMidIntegration),
    );
    const treeRemovalFailed = target.retainTrees
      ? false
      : yield* removeWorkspaceTrees(registry, integrated, beforeRemove).pipe(
          Effect.tapError((error) =>
            Effect.logWarning(`Integrated workspace trees remain on disk: ${error.message}`).pipe(Effect.annotateLogs("workspaceId", target.workspaceId)),
          ),
          Effect.isFailure,
        );
    return { record: integrated, workerRoot: worker(record), untouchedDriftPaths, treeRemovalFailed };
  }, locked);

  const revise = Effect.fn("GitWorkspaceEngine.revise")(function* (target: Model.WorkspaceSettledTarget) {
    const record = yield* settled(target);
    if (!Model.OPEN_WORKSPACE_STATUSES.has(record.status))
      return yield* Process.workspaceFailure("revise", "Workspace cannot be reopened in its current state.");
    const next = Model.reopenedWorkspaceRecord(record);
    yield* saveWorkspaceRecord(registry, next);
    return next.handle;
  }, locked);
  const discard = Effect.fn("GitWorkspaceEngine.discard")(function* (target: Model.WorkspaceSettledTarget) {
    const record = yield* settled(target);
    yield* discardRecord(registry, record, beforeRemove);
    owned.delete(target.workspaceId);
    return undefined;
  }, locked);
  const rebase = Effect.fn("GitWorkspaceEngine.rebase")(function* (target: Model.WorkspaceSettledTarget) {
    return yield* rebaseWorkspace(registry, yield* settled(target), beforeRemove);
  }, locked);
  // The tree a WorktreeCreate run targets, checked under the locks before any hook starts.
  const createHookTree = Effect.fn("GitWorkspaceEngine.createHookTree")(function* (target: Model.WorkspaceHookTarget) {
    const record = yield* checked(target);
    const preparation = target.preparationId;
    if (preparation === undefined ? record.status !== "active" : record.status !== "prepared" || record.preparation?.preparationId !== preparation)
      return yield* Process.workspaceFailure("hook", "The hook's tree is stale or unavailable.");
    return { root: preparation === undefined ? worker(record) : prepared(record, preparation), handle: record.handle };
  }, locked);
  // Withdraws a preparation whose WorktreeCreate hooks failed or were interrupted, so its
  // untested tree can never be integrated.
  const withdrawPreparation = Effect.fn("GitWorkspaceEngine.withdrawPreparation")(function* (target: Model.WorkspaceHookTarget, preparationId: string) {
    const record = yield* checked(target);
    if (record.status !== "prepared" || record.preparation?.preparationId !== preparationId) return undefined;
    // Failed hooks leave the reviewed revision frozen, with nothing to integrate.
    const frozen = Model.unpreparedWorkspaceRecord(record);
    yield* saveWorkspaceRecord(registry, frozen);
    yield* Trees.removePreparation(registry, frozen, preparationId, beforeRemove);
    return undefined;
  }, locked);
  /**
   * Runs the WorktreeCreate hooks in order, stopping at the first failure. They can run for up to an hour each, so they hold neither this process's operation
   * gate nor the checkout's store lock; the coordinator keeps the workspace busy meanwhile. The runner kills a hook's process group once it times out or is
   * interrupted, and a group it can't confirm stopped is a logged warning that fails no hook. A failed or interrupted run in a prepared tree withdraws the
   * preparation.
   */
  const runCreateHooks = Effect.fn("GitWorkspaceEngine.runCreateHooks")(function* (
    target: Model.WorkspaceHookTarget & { readonly hooks: ReadonlyArray<WorktreeHook>; readonly runId?: string | undefined },
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { root, handle } = yield* restore(gate(createHookTree(target)));
        const exit = yield* restore(Trees.runHooks(target.hooks, "WorktreeCreate", handle, root, target.runId)).pipe(Effect.exit);
        const preparationId = target.preparationId;
        if (Exit.isFailure(exit) && preparationId !== undefined)
          yield* gate(withdrawPreparation(target, preparationId)).pipe(
            Effect.catch((error) =>
              Effect.logWarning(`A preparation whose hooks failed remains: ${error.message}`).pipe(Effect.annotateLogs("workspaceId", target.workspaceId)),
            ),
          );
        return yield* exit;
      }),
    );
  });
  // Hooks compare against what was provisioned; inspection compares against the baseline.
  // A rebuilt worker already includes the reapplied changes, but still uses its baseline
  // to decide which included files are private.
  const workerChanges = Effect.fn("GitWorkspaceEngine.workerChanges")(function* (record: Model.WorkspaceRecord, expected?: string, preparation?: string) {
    const { repository, baseline } = record;
    const snapshot =
      preparation === undefined ? yield* Capture.captureWorker(record) : yield* Capture.captureWorker(record, prepared(record, preparation), expected);
    const unchanged = snapshot.tree === (expected ?? (yield* Capture.treeOf(repository, baseline)));
    const changedPaths = unchanged ? [] : yield* Capture.changedPaths(repository, expected ?? baseline, snapshot.tree);
    return { snapshot, changedPaths };
  });
  // WorktreeCreate hooks may only add ignored files such as dependencies (or credential files,
  // which captures leave out); anything else would enter the worker's proposal or invalidate
  // the prepared tree.
  const hookChanges = Effect.fn("GitWorkspaceEngine.hookChanges")(function* (target: Model.WorkspaceHookTarget) {
    const record = yield* checked(target);
    const preparation = target.preparationId;
    if (preparation === undefined && record.status !== "active")
      return yield* Process.workspaceFailure("hook", "Only an active workspace's worker runs hooks.");
    if (preparation !== undefined && (record.status !== "prepared" || record.preparation?.preparationId !== preparation || record.preparedTree === undefined))
      return yield* Process.workspaceFailure("hook", "Preparation is stale or unknown.");
    const expected = preparation === undefined ? record.rebasedTree : record.preparedTree;
    return (yield* workerChanges(record, expected, preparation)).changedPaths;
  }, locked);
  // Captures the worker tree like freeze, but records no revision.
  const inspectWorkerChanges = Effect.fn("GitWorkspaceEngine.inspectWorkerChanges")(function* (target: Model.WorkspaceSettledTarget) {
    const record = yield* settled(target);
    if (!Model.OPEN_WORKSPACE_STATUSES.has(record.status)) return yield* Process.workspaceFailure("inspect", "The worker tree is no longer available.");
    const { snapshot, changedPaths } = yield* workerChanges(record);
    return {
      changedPaths,
      uncapturedPaths: snapshot.droppedPaths,
      diffStat: changedPaths.length === 0 ? [] : yield* Capture.diffStat(record.repository, record.baseline, snapshot.tree),
    } satisfies Model.WorkspaceWorkerChanges;
  }, locked);
  const inspect = (target: Model.WorkspaceTarget) => checked(target, false);
  // Reading takes no lock: freeze commits the patch file before the record that names it.
  const currentRevision = (target: Model.WorkspaceTarget) => inspect(target).pipe(Effect.flatMap((record) => Capture.revisionWithDiff(registry, record)));
  return {
    create,
    freeze,
    prepare,
    integrate,
    revise,
    rebase,
    discard,
    ...recoveryOperations(session, beforeRemove),
    runCreateHooks,
    hookChanges,
    inspectWorkerChanges,
    inspect,
    revision: currentRevision,
  };
});
