import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Arr from "effect/Array";
import { isStrictlyInsidePath } from "pi-cosmic-core/platform/paths";
import {
  CrossProcessLock,
  crossProcessLockHolder,
  type CrossProcessLease,
  type CrossProcessLockContract,
  type CrossProcessLockError,
} from "pi-cosmic-core/platform/cross-process-lock";
import { SafeFile } from "pi-cosmic-core/platform/safe-file";
import { synchronousRandomUuid } from "pi-cosmic-core/platform/native-crypto";
import { nodeFsPromises as fs, nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import * as Model from "../workspace/model.ts";
import * as Process from "./git-worktree-process.ts";
import { homeDisplayPath } from "../ui/display-path.ts";

/**
 * Only used after checking the record's paths against the managed identity. Recovery and collection always derive the directory from the registry and ID, never
 * a saved path.
 */
export const worker = (record: Model.WorkspaceRecord) => path.join(record.handle.artifactRoot, "worker");
export const prepared = (record: Model.WorkspaceRecord, id: string) => path.join(record.handle.artifactRoot, `prepare-${id}`);

/** The session directory relative to the source root, which the worker tree mirrors. */
export const workspaceSubdirectory = (record: Model.WorkspaceRecord) => path.relative(record.handle.sourceRoot, record.handle.sourceCwd);

const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(Model.WorkspaceRecordSchema));
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Model.WorkspaceRecordSchema));

export const newWorkspaceId = Effect.try({
  try: synchronousRandomUuid,
  catch: () => Process.workspaceFailure("identity", "Unable to allocate workspace identity."),
});
export const validWorkspaceId = (id: string) => /^[a-f0-9-]{36}$/u.test(id);
export const workspaceDirectory = (root: string, id: string) => path.join(root, id);

export const initializeWorkspaceStore = Effect.fn("GitWorktreeStore.initializeWorkspaceStore")(function* (root: string) {
  yield* Process.checkDirectory(root, "initialize");
  yield* Process.checkDirectory(root);
  if (Process.isSharedOrForeign(yield* Process.workspaceIO("registry", () => fs.lstat(root))))
    return yield* Process.workspaceFailure("registry", "Workspace registry must be private and owned by the current user.");
  return undefined;
});

/** Rename and directory sync form one commit. Publish ownership only after both succeed. */
export const commitRename = Effect.fn("GitWorktreeStore.commitRename")(function* (operation: string, from: string, to: string, onCommitted?: () => void) {
  yield* Process.workspaceIO(operation, () => fs.rename(from, to));
  yield* Process.syncWorkspaceDirectory(path.dirname(to));
  onCommitted?.();
}, Effect.uninterruptible);

export const saveWorkspaceRecord = Effect.fn("GitWorktreeStore.saveWorkspaceRecord")(function* (
  root: string,
  record: Model.WorkspaceRecord,
  onCommitted?: () => void,
) {
  const directory = workspaceDirectory(root, record.handle.workspaceId);
  yield* Process.checkDirectory(directory);
  const id = yield* newWorkspaceId;
  const temporary = path.join(directory, `${id}.tmp`);
  const lastChangedAt = yield* Clock.currentTimeMillis;
  const data = yield* encodeRecord({ ...record, lastChangedAt }).pipe(Effect.mapError(() => Process.workspaceFailure("registry", "Invalid workspace record.")));
  if (Buffer.byteLength(data, "utf8") > MAX_RECORD_BYTES)
    return yield* Process.workspaceFailure("registry", "Encoded workspace record exceeds recovery size limit.");
  yield* Process.writeWorkspaceFile(temporary, new TextEncoder().encode(data), 0o600);
  return yield* commitRename("registry", temporary, path.join(directory, "record.json"), onCommitted);
});

// Git's own stdout bound for workspace commands.
export const MAX_REVISION_DIFF_BYTES = 48 * 1024 * 1024;
export const revisionDiffFile = (root: string, id: string) => path.join(workspaceDirectory(root, id), "revision.diff");

/**
 * Moves a checked patch file into place as the workspace's current revision patch. Freeze commits it before the record that names the revision, so a frozen
 * record's patch is always this file.
 */
export const commitRevisionDiff = (root: string, id: string, file: string) => commitRename("freeze", file, revisionDiffFile(root, id));

/** The current revision patch's bytes, kept out of the record so listings stay small. */
export const readRevisionDiff = Effect.fn("GitWorktreeStore.readRevisionDiff")(function* (root: string, id: string) {
  const safe = yield* SafeFile;
  const { bytes } = yield* safe
    .readContainedRegularFile(revisionDiffFile(root, id), root, MAX_REVISION_DIFF_BYTES)
    .pipe(Effect.mapError(() => Process.workspaceFailure("revision", "Cannot read the revision patch.")));
  return bytes;
});

export const readWorkspaceRecord = Effect.fn("GitWorktreeStore.readWorkspaceRecord")(function* (root: string, id: string) {
  if (!validWorkspaceId(id)) return yield* Process.workspaceFailure("authorization", "Unknown workspace identity.");
  const directory = workspaceDirectory(root, id);
  yield* Process.checkDirectory(directory);
  const safe = yield* SafeFile;
  const { bytes } = yield* safe
    .readContainedRegularFile(path.join(directory, "record.json"), root, MAX_RECORD_BYTES)
    .pipe(Effect.mapError(() => Process.workspaceFailure("registry", "Cannot read workspace recovery record.")));
  const record = yield* decodeRecord(new TextDecoder().decode(bytes)).pipe(
    Effect.mapError(() => Process.workspaceFailure("registry", "Invalid workspace recovery record.")),
  );
  if (record.handle.workspaceId !== id || path.dirname(record.handle.cwd) === record.handle.sourceRoot)
    return yield* Process.workspaceFailure("registry", "Workspace recovery identity is invalid.");
  return record;
});

/** How long a workspace operation waits for another session's operation on the same checkout. */
const WORKSPACE_LOCK_WAIT = Duration.minutes(2);
const WORKSPACE_LOCK_POLL = Duration.millis(200);

export const workspaceLockDirectory = (registry: string) => path.join(registry, "locks");
export const sourceLockNamespace = (sourceRoot: string) => `workspace-source:${sourceRoot}`;

/** Held by a live engine; free once the session that created a workspace has ended. */
export const ownerLockNamespace = (token: string) => `workspace-owner:${token}`;

const lockFailure = (error: CrossProcessLockError, directory: string) =>
  Model.WorkspaceError.make({
    operation: "lock",
    message:
      error.reason === "recovery-required"
        ? "The workspace lock for this checkout needs manual recovery."
        : "The workspace lock for this checkout couldn't be prepared.",
    detail:
      error.reason === "recovery-required"
        ? `Lock: ${homeDisplayPath(error.slot ?? directory)}\nIts owner evidence is damaged or its directory permissions are unsafe. Remove that lock directory only after confirming no Pi session is changing workspaces for this checkout.`
        : `Lock directory: ${homeDisplayPath(directory)}\nIt must be a private directory owned by the current user.`,
  });

// A session's own operations queue behind its operation gate before taking the lock, so a holder
// in this process is another engine here, such as another session of this Pi process.
const lockTimeout = (sourceRoot: string, directory: string) => {
  const holder = crossProcessLockHolder(sourceLockNamespace(sourceRoot), { directory });
  const here = holder.ownerPid === process.pid;
  return Model.WorkspaceError.make({
    operation: "lock",
    message: here
      ? "Another workspace operation in this Pi process is still changing workspaces for this checkout."
      : "Another Pi session is still changing workspaces for this checkout.",
    detail: Arr.join(
      [
        `Lock: ${homeDisplayPath(holder.slot)}`,
        `Owner: ${holder.ownerPid === undefined ? "unknown process" : `process ${holder.ownerPid}${here ? " (this Pi process)" : ""}`}`,
        `Waited ${Duration.format(WORKSPACE_LOCK_WAIT)}. Try again once that operation finishes; a lock whose process has exited is reclaimed automatically.`,
      ],
      "\n",
    ),
  });
};

const releaseLease = (lease: CrossProcessLease) =>
  Effect.try({ try: () => lease.release(), catch: () => Process.workspaceFailure("lock", "The workspace lock couldn't be released.") }).pipe(
    Effect.catch((error) => Effect.logWarning(`${error.message} It is reclaimed once this process exits.`)),
  );

/** Runs `effect` under a lease on `namespace` when it is free, without waiting. */
export const withFreeLock = <A, E, R>(
  locks: CrossProcessLockContract,
  directory: string,
  namespace: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<Option.Option<A>, E | Model.WorkspaceError, R> =>
  Effect.acquireUseRelease(
    locks.tryAcquire(namespace).pipe(Effect.mapError((error) => lockFailure(error, directory))),
    (lease) => (lease ? Effect.asSome(effect) : Effect.succeed(Option.none<A>())),
    (lease) => (lease ? releaseLease(lease) : Effect.void),
  );

/**
 * Serializes workspace operations on one source checkout across every Pi process sharing the agent directory, waiting interruptibly for another session's
 * operation to finish.
 */
export const withWorkspaceStoreLock = <A, E, R>(
  locks: CrossProcessLockContract,
  directory: string,
  sourceRoot: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | Model.WorkspaceError, R> =>
  withFreeLock(locks, directory, sourceLockNamespace(sourceRoot), effect).pipe(
    Effect.repeat({ schedule: Schedule.spaced(WORKSPACE_LOCK_POLL).pipe(Schedule.upTo({ duration: WORKSPACE_LOCK_WAIT })), until: Option.isSome }),
    Effect.flatMap((value) => Effect.fromOption(value).pipe(Effect.mapError(() => lockTimeout(sourceRoot, directory)))),
  );

/** Authority and checkout serialization shared by live workspaces and orphan recovery. */
export const workspaceSession = Effect.fn("GitWorktreeStore.session")(function* (registry: string) {
  const lockDirectory = workspaceLockDirectory(registry);
  const locks = yield* CrossProcessLock;
  const owned = new Set<string>();
  // Held from this engine's first workspace until its scope closes, so another session can
  // prove this one ended before discarding a workspace it left behind.
  let presence: { readonly token: string; readonly lease: CrossProcessLease } | undefined;
  yield* Effect.addFinalizer(() =>
    Effect.try({ try: () => presence?.lease.release(), catch: () => Process.workspaceFailure("lock", "The workspace owner lease couldn't be released.") }).pipe(
      Effect.ignore,
    ),
  );
  // Uninterruptible so a lease acquired while an interrupt waits is recorded for the finalizer.
  const ownerPresence = Effect.gen(function* () {
    if (presence) return presence.token;
    const token = yield* newWorkspaceId;
    const lease = yield* locks
      .tryAcquire(ownerLockNamespace(token))
      .pipe(Effect.mapError(() => Process.workspaceFailure("lock", "The workspace owner lease couldn't be acquired.")));
    if (!lease) return yield* Process.workspaceFailure("lock", "The workspace owner lease is already held.");
    presence = { token, lease };
    return token;
  }).pipe(Effect.uninterruptible);
  const managedRecord = Effect.fn("GitWorkspaceEngine.managedRecord")(function* (workspaceId: string) {
    const record = yield* readWorkspaceRecord(registry, workspaceId);
    const relative = workspaceSubdirectory(record);
    if (
      (relative !== "" && !isStrictlyInsidePath(record.handle.sourceRoot, record.handle.sourceCwd)) ||
      record.handle.artifactRoot !== workspaceDirectory(registry, workspaceId) ||
      record.handle.cwd !== path.join(worker(record), relative)
    )
      return yield* Process.workspaceFailure("authorization", "Workspace paths do not match managed identity.");
    return record;
  });
  const checked = Effect.fn("GitWorkspaceEngine.checked")(function* (target: Model.WorkspaceTarget, requireLiveOwner: boolean = true) {
    const record = yield* managedRecord(target.workspaceId);
    if (record.handle.ownerId !== target.ownerId || (requireLiveOwner && !owned.has(target.workspaceId)))
      return yield* Process.workspaceFailure("authorization", "Workspace is not owned by this parent and live session.");
    return record;
  });
  const settled = (target: Model.WorkspaceSettledTarget) =>
    target.processCleanupConfirmed ? checked(target) : Effect.fail(Process.workspaceFailure("cleanup", "Process cleanup must be independently confirmed."));
  // Lock order: an operation holds at most one store lock, keyed by its record's source
  // checkout. Owner leases (orphan discard) are only taken inside it.
  const lockedSource = <A, E, R>(sourceRoot: string, effect: Effect.Effect<A, E, R>) => withWorkspaceStoreLock(locks, lockDirectory, sourceRoot, effect);
  // The source root never changes for a record, so reading it before the lock is safe; the
  // operation itself rereads the record under the lock.
  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>, target: Model.WorkspaceOrphanTarget) =>
    readWorkspaceRecord(registry, target.workspaceId).pipe(Effect.flatMap((record) => lockedSource(record.handle.sourceRoot, effect)));

  const tryLock =
    (namespace: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      withFreeLock(locks, lockDirectory, namespace, effect);
  return {
    registry,
    owned,
    ownerPresence,
    managedRecord,
    checked,
    settled,
    lockedSource,
    locked,
    tryOwner: (record: Model.WorkspaceRecord) => tryLock(ownerLockNamespace(record.ownerLease)),
    trySource: (record: Model.WorkspaceRecord) => tryLock(sourceLockNamespace(record.handle.sourceRoot)),
  };
});
export type WorkspaceSession = Effect.Success<ReturnType<typeof workspaceSession>>;
