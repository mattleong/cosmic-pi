import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Order from "effect/Order";
import type { SafeFile } from "pi-cosmic-core";
import * as Model from "../workspace/model.ts";
import { nodeFsPromises as fs, nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import { captureWorker, freezeRecord, deleteWorkspaceRefs, treeOf } from "./git-capture.ts";
import { listedWorkspaceTrees, removeWorkspaceTree, type BeforeTreeRemoval } from "./git-worktree-trees.ts";
import * as Process from "./git-worktree-process.ts";
import { rollbackIntegration } from "./git-worktree-integration.ts";
import { canonicalizeWriterDirectory } from "./writer-lease.ts";
import * as Store from "./git-worktree-store.ts";

/**
 * Refuses unless the worker path still names its original writer-directory identity. The caller holds the original writer lease, so a matching identity proves
 * no writer is left there.
 */
const requireOriginalWorker = Effect.fn("GitWorktreeRecovery.requireOriginalWorker")(function* (record: Model.WorkspaceRecord, operation: string) {
  const refusal = () =>
    Process.workspaceRefusal(operation, `The original worker directory changed; ${operation} is unsafe.`, {
      path: record.handle.cwd,
      rule: "an orphan's worker path must still name its original writer-directory identity",
      remedy: "Preserve both trees and the recovery record. Independently confirm every writer and descendant has stopped, then recover the artifact manually.",
    });
  if (record.handle.writerCwd === undefined) return yield* refusal();
  const current = yield* canonicalizeWriterDirectory(record.handle.cwd).pipe(Effect.mapError(refusal));
  if (!Model.isOriginalWorker(record.handle, current)) return yield* refusal();
  return undefined;
});

const editableTreeName = (name: string) => name === "worker" || /^prepare-[a-f0-9-]{36}$/u.test(name);

/**
 * Removes the workspace's linked worktrees (prepared trees first, then the worker), Git's entries for them, and its refs. Proves the removal complete.
 * `beforeRemove` runs before each removal and keeps the tree when it fails.
 */
export const removeWorkspaceTrees = Effect.fn("GitWorktreeRecovery.removeWorkspaceTrees")(function* (
  registry: string,
  record: Model.WorkspaceRecord,
  beforeRemove?: BeforeTreeRemoval,
  orphan = false,
) {
  const directory = Store.workspaceDirectory(registry, record.handle.workspaceId);
  const worker = path.join(directory, "worker");
  const remaining = Effect.gen(function* () {
    const listed = yield* listedWorkspaceTrees(registry, record);
    const names = yield* Process.workspaceIO("discard", () => fs.readdir(directory));
    const trees = new Set(listed.keys());
    for (const name of names) if (editableTreeName(name)) trees.add(path.join(directory, name));
    // Keep the worker available for identity checks until every preparation is gone.
    if (trees.delete(worker)) trees.add(worker);
    return { listed, trees };
  });
  const { listed, trees } = yield* remaining;
  for (const tree of trees) {
    // Service, source-lock, and owner-lease checks can all wait. Revalidate at removal,
    // not merely before entering the engine, while the original writer lease is held.
    if (orphan) yield* requireOriginalWorker(record, "discard");
    if (beforeRemove) yield* beforeRemove(record, tree);
    yield* removeWorkspaceTree(registry, record, tree, listed);
  }
  if ((yield* remaining).trees.size > 0) return yield* Process.workspaceFailure("recovery", "Editable workspace trees remain; discard is incomplete.");
  yield* deleteWorkspaceRefs(record.repository, record.handle.workspaceId);
  return undefined;
});

// No discard is recorded until a stopped integration is undone and all trees are gone.
export const discardRecord = Effect.fn("GitWorktreeRecovery.discardRecord")(function* (
  registry: string,
  record: Model.WorkspaceRecord,
  beforeRemove: BeforeTreeRemoval | undefined,
  orphan = false,
) {
  if (record.status === "integrating") yield* rollbackIntegration(record);
  yield* removeWorkspaceTrees(registry, record, beforeRemove, orphan);
  yield* Store.saveWorkspaceRecord(registry, { ...record, status: "discarded" });
});

const inspectRegistry = Effect.fn("GitWorktreeRecovery.inspectRegistry")(function* (registry: string) {
  yield* Process.checkDirectory(registry, true);
  const stat = yield* Process.workspaceIOIfPresent("registry", () => fs.lstat(registry));
  if (!stat) return undefined;
  if (!stat.isDirectory() || stat.isSymbolicLink() || Process.isSharedOrForeign(stat))
    return yield* Process.workspaceFailure("registry", "Workspace registry path or permissions are invalid.");
  return stat;
});

export const listWorkspaceRecords = Effect.fn("GitWorktreeRecovery.listWorkspaceRecords")(function* (registry: string) {
  const records: Model.WorkspaceRecord[] = [];
  const unavailable: Model.UnavailableWorkspaceArtifact[] = [];
  const before = yield* inspectRegistry(registry);
  if (!before) return { records, unavailable };
  const names = yield* Process.workspaceIO("registry", () => fs.readdir(registry));
  for (const workspaceId of Arr.sort(Arr.filter(names, Store.validWorkspaceId), Order.String)) {
    const record = yield* Store.readWorkspaceRecord(registry, workspaceId).pipe(Effect.catchTag("WorkspaceError", () => Effect.void));
    if (record) records.push(record);
    else unavailable.push({ workspaceId, status: "unavailable", reason: "recovery-record-unavailable" });
  }
  const after = yield* inspectRegistry(registry);
  if (!after || before.dev !== after.dev || before.ino !== after.ino)
    return yield* Process.workspaceFailure("registry", "Workspace registry changed during listing.");
  return { records, unavailable };
});

/** Discarded and integrated records stay this long for inspection, like delivered reports. */
const WORKSPACE_RECORD_RETENTION = Duration.days(7);

const COLLECTED_PREFIX = ".collected-";

const removeCollected = (directory: string) => Process.workspaceIO("collect", () => fs.rm(directory, { recursive: true, force: true }));

const collectRecord = Effect.fn("GitWorktreeRecovery.collectRecord")(function* (registry: string, workspaceId: string, now: number) {
  const record = yield* Store.readWorkspaceRecord(registry, workspaceId);
  if (!Model.isFinishedWorkspace(record)) return false;
  const directory = Store.workspaceDirectory(registry, workspaceId);
  yield* Process.checkDirectory(directory);
  const saved = yield* Process.workspaceIO("collect", () => fs.stat(path.join(directory, "record.json")));
  if (now - saved.mtimeMs < Duration.toMillis(WORKSPACE_RECORD_RETENTION)) return false;
  const names = yield* Process.workspaceIO("collect", () => fs.readdir(directory));
  if (Arr.some(names, editableTreeName)) return false;
  // Discard already deleted them; a repository that is gone has none left to delete.
  yield* deleteWorkspaceRefs(record.repository, workspaceId).pipe(Effect.ignore);
  // Renaming first keeps a half-removed directory out of every listing.
  const retired = path.join(registry, `${COLLECTED_PREFIX}${workspaceId}`);
  yield* Store.commitRename("collect", directory, retired);
  yield* removeCollected(retired);
  return true;
});

const hasEditableTree = (registry: string, workspaceId: string) =>
  Process.workspaceIOIfPresent("collect", () => fs.readdir(Store.workspaceDirectory(registry, workspaceId))).pipe(
    Effect.map((names) => Arr.some(names ?? [], editableTreeName)),
  );

// A crashed create was never handed out; integration kept its trees for running agents.
// Recheck the listed status under the source lock, and remove only while holding the owner lease.
const collectTrees = Effect.fn("GitWorktreeRecovery.collectTrees")(function* (
  { registry, tryOwner }: Store.WorkspaceSession,
  listed: Model.WorkspaceRecord,
  beforeRemove?: BeforeTreeRemoval,
) {
  const { workspaceId } = listed.handle;
  const record = yield* Store.readWorkspaceRecord(registry, workspaceId);
  const creating = listed.status === "creating";
  if (creating) {
    if (record.status !== "creating") return false;
  } else {
    if (!Model.isFinishedWorkspace(record)) return false;
    yield* Process.checkDirectory(Store.workspaceDirectory(registry, workspaceId));
    if (!(yield* hasEditableTree(registry, workspaceId))) return false;
  }
  const removed = yield* tryOwner(record)(
    Effect.gen(function* () {
      yield* removeWorkspaceTrees(registry, record, creating ? undefined : beforeRemove);
      if (creating) yield* Store.saveWorkspaceRecord(registry, { ...record, status: "discarded" });
    }),
  );
  return Option.isSome(removed);
});

/**
 * Deletes discarded and integrated records once they are a week old, unless an editable tree remains, and discards creates whose session ended before they
 * finished. Trees integration kept go first, once nothing can still use them. Unreadable artifacts are never touched.
 */
const collectWorkspaceRecords = Effect.fn("GitWorktreeRecovery.collectWorkspaceRecords")(function* (
  session: Store.WorkspaceSession,
  beforeRemove?: BeforeTreeRemoval,
) {
  const { registry, owned, trySource } = session;
  const now = yield* Clock.currentTimeMillis;
  const { records } = yield* listWorkspaceRecords(registry);
  const collected: string[] = [];
  // Runs under the source checkout's lock, or not at all while another session holds it; a
  // failure is logged and leaves the record for the next collection.
  const attempt = (record: Model.WorkspaceRecord, failure: string, effect: Effect.Effect<boolean, Model.WorkspaceError, SafeFile>) =>
    trySource(record)(effect).pipe(
      Effect.map(Option.getOrElse(() => false)),
      Effect.catchTag("WorkspaceError", (error) =>
        Effect.logWarning(`${failure}: ${error.message}`).pipe(Effect.annotateLogs("workspaceId", record.handle.workspaceId), Effect.as(false)),
      ),
    );
  for (const record of records) {
    const workspaceId = record.handle.workspaceId;
    const creating = record.status === "creating";
    if ((!creating && !Model.isFinishedWorkspace(record)) || owned.has(workspaceId)) continue;
    if (creating || (yield* hasEditableTree(registry, workspaceId).pipe(Effect.orElseSucceed(() => false))))
      yield* attempt(
        record,
        creating ? "Abandoned workspace was not removed" : "Retained workspace trees were not removed",
        collectTrees(session, record, beforeRemove),
      );
    if (creating) continue;
    if (yield* attempt(record, "Workspace record was not collected", collectRecord(registry, workspaceId, now))) collected.push(workspaceId);
  }
  const names = yield* Process.workspaceIOIfPresent("collect", () => fs.readdir(registry));
  for (const name of names ?? []) if (Fn.pipe(name, Str.startsWith(COLLECTED_PREFIX))) yield* removeCollected(path.join(registry, name));
  return collected;
});

/** Discard, takeover, and the sweep of workspaces whose creating session has ended. */
export const recoveryOperations = (session: Store.WorkspaceSession, beforeRemove?: BeforeTreeRemoval) => {
  const { registry, owned, managedRecord, locked, tryOwner, ownerPresence } = session;
  const listRecords = listWorkspaceRecords(registry);
  // Runs `effect` holding the orphan's free owner lease, which proves its creating session ended.
  const whileOwnerEnded = Effect.fn("GitWorkspaceEngine.whileOwnerEnded")(function* <A>(
    record: Model.WorkspaceRecord,
    effect: Effect.Effect<A, Model.WorkspaceError, SafeFile>,
  ) {
    if (owned.has(record.handle.workspaceId))
      return yield* Process.workspaceFailure("authorization", "This session owns the workspace; discard it as its parent.");
    const result = yield* tryOwner(record)(effect);
    if (Option.isNone(result)) return yield* Process.workspaceFailure("authorization", "The session that created this workspace is still running.");
    return result.value;
  });
  // An orphan's creating session has ended (its owner lease is free); the caller separately
  // proves no writer still holds the worker tree.
  const discardOrphan = Effect.fn("GitWorkspaceEngine.discardOrphan")(function* (target: Model.WorkspaceOrphanTarget) {
    const record = yield* managedRecord(target.workspaceId);
    return yield* whileOwnerEnded(record, discardRecord(registry, record, beforeRemove, true));
  }, locked);
  // Hands an orphan's ownership to this session: the record names the new owner and this
  // engine's owner lease, so a later session can again prove this one ended. Adopting a
  // workspace this session already adopted for the same owner returns it again.
  const adopt = Effect.fn("GitWorkspaceEngine.adopt")(function* (target: Model.WorkspaceAdoptTarget) {
    const record = yield* managedRecord(target.workspaceId);
    if (owned.has(target.workspaceId)) {
      if (record.handle.ownerId === target.ownerId) return record.handle;
      return yield* Process.workspaceFailure("authorization", "This session already owns the workspace under another parent.");
    }
    if (!Model.OPEN_WORKSPACE_STATUSES.has(record.status))
      return yield* Process.workspaceRefusal(
        "adopt",
        record.status === "integrating" ? "The orphan was left mid-integration; it can only be discarded." : "The orphan has no open worker tree to take over.",
        {
          path: path.join(record.handle.artifactRoot, "record.json"),
          rule: "only an active, frozen, or prepared orphan can be adopted",
          remedy: record.status === "integrating" ? "Discard it to roll the published files back." : "Start a new writer instead.",
        },
      );
    const ownerLease = yield* ownerPresence;
    return yield* whileOwnerEnded(
      record,
      Effect.gen(function* () {
        yield* requireOriginalWorker(record, "takeover");
        const handle = { ...record.handle, ownerId: target.ownerId };
        yield* Store.saveWorkspaceRecord(registry, { ...record, handle, ownerLease }, () => {
          owned.add(target.workspaceId);
        });
        return handle;
      }),
    );
  }, locked);
  // Unfinished records another session created whose owner lease is free right now.
  const endedOwners = (records: ReadonlyArray<Model.WorkspaceRecord>) =>
    Effect.filter(records, (record) =>
      owned.has(record.handle.workspaceId) || Model.isFinishedWorkspace(record)
        ? Effect.succeed(false)
        : tryOwner(record)(Effect.void).pipe(
            Effect.map(Option.isSome),
            Effect.orElseSucceed(() => false),
          ),
    ).pipe(Effect.map(Arr.map((record) => record.handle.workspaceId)));
  /** Records the orphan sweep may discard. A plain candidate scan: `sweepOrphan` rechecks each one under its checkout's lock and owner lease. */
  const eligible = (record: Model.WorkspaceRecord, now: number, minimumAgeMillis: number) =>
    !owned.has(record.handle.workspaceId) && Model.OPEN_WORKSPACE_STATUSES.has(record.status) && now - record.lastChangedAt >= minimumAgeMillis;
  const sweepCandidates = Effect.fn("GitWorkspaceEngine.sweepCandidates")(function* (input: { readonly minimumAgeMillis: number }) {
    const now = yield* Clock.currentTimeMillis;
    const { records } = yield* listRecords;
    return Arr.filter(records, (record) => eligible(record, now, input.minimumAgeMillis));
  });
  /**
   * Discards an orphan unchanged for `minimumAgeMillis`, keeping its worker's changes as the revision patch beside the record until collection removes both.
   * Returns undefined, changing nothing, for a record takeover would refuse or one that changed meanwhile. The caller holds the original writer lease.
   */
  const sweepOrphan = Effect.fn("GitWorkspaceEngine.sweepOrphan")(function* (target: Model.WorkspaceSweepTarget) {
    const record = yield* managedRecord(target.workspaceId);
    const now = yield* Clock.currentTimeMillis;
    if (!eligible(record, now, target.minimumAgeMillis)) return undefined;
    const swept = yield* tryOwner(record)(
      Effect.gen(function* () {
        yield* requireOriginalWorker(record, "sweep");
        const frozen = record.revision;
        const current = frozen !== undefined && (yield* captureWorker(record)).tree === (yield* treeOf(record.repository, frozen.revisionId));
        // A frozen revision the worker still matches keeps its patch; otherwise the worker's
        // changes are frozen anew.
        const kept = current ? record : (yield* freezeRecord(registry, { ...Model.unpreparedWorkspaceRecord(record), status: "active" })).record;
        yield* discardRecord(registry, { ...kept, disposition: "orphan-swept" }, beforeRemove, true);
        return {
          workspaceId: target.workspaceId,
          sourceRoot: record.handle.sourceRoot,
          changedPathCount: kept.revision?.changedPaths.length ?? 0,
          patchPath: Store.revisionDiffFile(registry, target.workspaceId),
        };
      }),
    );
    return Option.getOrUndefined(swept);
  }, locked);
  const listAll = Effect.gen(function* () {
    const listing = yield* listRecords;
    const ended = yield* endedOwners(listing.records);
    return ended.length > 0 ? { ...listing, endedOwners: ended } : listing;
  });
  const list = (input: { readonly ownerId: string }) =>
    listRecords.pipe(Effect.map(({ records }) => Arr.filter(records, (record) => record.handle.ownerId === input.ownerId)));
  return { discardOrphan, adopt, sweepCandidates, sweepOrphan, list, listRecords, listAll, collectGarbage: collectWorkspaceRecords(session, beforeRemove) };
};
