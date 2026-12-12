import * as Effect from "effect/Effect";
import * as Filter from "effect/Filter";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { indexOfFrom } from "pi-cosmic-core/text-scan";
import * as Order from "effect/Order";
import type { WorkspaceDiffStatFile } from "../workspace/diffstat.ts";
import { credentialPrivatePath, credentialWorkspacePath } from "../workspace/policy.ts";
import { nodeFsPromises as fs, nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import * as Process from "./git-worktree-process.ts";
import { gitPath, sourceIdentity } from "./git-repository.ts";
import type { WorkspaceRecord } from "../workspace/model.ts";
import * as Store from "./git-worktree-store.ts";

/** Untracked files a capture of the user's checkout leaves out: any credential-shaped name, so local secrets never enter the repository's objects. */
const sourceLeftOut = credentialWorkspacePath;
/**
 * Untracked files a capture of a private tree (worker or prepared) leaves out: credential files a writer created, but not credential-named source such as
 * `credentials.ts`.
 */
export const workerLeftOut = credentialPrivatePath;

const unmergedRefusal = (name: string) =>
  Process.workspaceRefusal("snapshot", "The checkout has unresolved merge conflicts.", {
    path: name,
    rule: "unmerged index entries are unsupported",
    remedy: "Resolve the conflicts and stage the results.",
  });

/** Index updates are NUL-delimited to keep every path literal, even one starting with a dash. */
export const updatePaths = (root: string, mode: "--force-remove" | "--add", names: ReadonlyArray<string>, environment?: Process.GitOptions["environment"]) =>
  names.length === 0
    ? Effect.void
    : Process.git(root, ["update-index", mode, "-z", "--stdin"], { ...(environment && { environment }), stdin: Process.nulTerminated(names) });

/** The paths with unmerged entries in the index of the tree at `root`, each once. */
export const unmergedPaths = (root: string, options?: Process.GitOptions) =>
  Process.gitFields(root, ["ls-files", "--unmerged", "-z"], options).pipe(
    Effect.map((lines) => Arr.dedupe(Arr.map(lines, (line) => Fn.pipe(line, Str.slice(indexOfFrom(line, "\t", 0) + 1))))),
  );

/** Runs `use` with a temporary index in `scratch`, so Git never reads or writes a real one. */
export const withScratchIndex = Effect.fn("GitCapture.withScratchIndex")(function* <A, E, R>(
  scratch: string,
  use: (environment: { readonly GIT_INDEX_FILE: string }) => Effect.Effect<A, E, R>,
) {
  const index = path.join(scratch, `${yield* Store.newWorkspaceId}.index`);
  return yield* use({ GIT_INDEX_FILE: index }).pipe(Effect.ensuring(Process.workspaceIO("index", () => fs.rm(index, { force: true })).pipe(Effect.ignore)));
});

// Git trusts an entry's cached stat data only when the file's mtime is older than the index
// file's, so a copy keeps the original's mtime, a second earlier: a file rewritten with the same
// size just after the index was written must still be rehashed. A checkout without an index file
// has nothing staged.
const copyIndex = Effect.fn("GitCapture.copyIndex")(function* (real: string, copy: string) {
  const stat = yield* Process.workspaceIOIfPresent("snapshot", () => fs.stat(real));
  if (!stat) return;
  yield* Process.workspaceIO("snapshot", () => fs.copyFile(real, copy));
  yield* Process.workspaceIO("snapshot", () => fs.utimes(copy, stat.atimeMs / 1000, (stat.mtimeMs - 1000) / 1000));
});

/**
 * Captures the tree at `root` as Git would commit `git add -A` without touching its index: a copy of the real index (keeping skip-worktree and assume-unchanged
 * bits) takes every tracked change and the untracked files Git's ignore rules leave eligible, except those `leaveOut` names. Untracked nested repositories are
 * never captured. The copy lives in `scratch`. `included` names files `.worktreeinclude` copied in: they are left out silently, even when staged or no longer
 * ignored, and Git never hashes them.
 */
export const captureTree = (root: string, scratch: string, leaveOut: (name: string) => boolean, included: ReadonlyArray<string> = []) =>
  withScratchIndex(scratch, (environment) =>
    Effect.gen(function* () {
      const real = yield* gitPath(root, "index");
      yield* copyIndex(real, environment.GIT_INDEX_FILE);
      const [unmerged] = yield* unmergedPaths(root, { environment });
      if (unmerged !== undefined) return yield* unmergedRefusal(unmerged);
      const omitted = new Set(included);
      yield* updatePaths(root, "--force-remove", included, environment);
      yield* Process.git(root, ["add", "--update"], { environment });
      const untracked = Arr.filter(
        yield* Process.gitFields(root, ["ls-files", "--others", "--exclude-standard", "-z"], { environment }),
        (name) => !Fn.pipe(name, Str.endsWith("/")) && !omitted.has(name),
      );
      const [droppedPaths, added] = Arr.partition(untracked, Filter.fromPredicate(leaveOut));
      yield* updatePaths(root, "--add", added, environment);
      const tree = yield* Process.git(root, ["write-tree"], { environment }).pipe(Effect.flatMap(Process.oid));
      return { tree, droppedPaths: Arr.sort(droppedPaths, Order.String) };
    }),
  );

/** Commits `tree` unsigned with the placeholder identity; the nonce keeps every capture distinct. */
export const commitTree = Effect.fn("GitCapture.commitTree")(function* (repository: string, tree: string, parent: string, message: string) {
  const nonce = yield* Store.newWorkspaceId;
  return yield* Process.repositoryGit(repository, ["commit-tree", "--no-gpg-sign", "-p", parent, "-m", `${message} ${nonce}`, tree]).pipe(
    Effect.flatMap(Process.oid),
  );
});

const workspaceRefPrefix = (workspaceId: string) => `refs/pi/workspaces/${workspaceId}/`;

/** The ref that keeps one of a workspace's commits reachable in the user's repository. */
export const workspaceRef = (workspaceId: string, name: string) => `${workspaceRefPrefix(workspaceId)}${name}`;

export const setWorkspaceRef = (record: WorkspaceRecord, name: string, commit: string) =>
  Process.repositoryGit(record.repository, ["update-ref", workspaceRef(record.handle.workspaceId, name), commit]);

/** Deletes every ref the workspace keeps in the repository. */
export const deleteWorkspaceRefs = Effect.fn("GitCapture.deleteWorkspaceRefs")(function* (repository: string, workspaceId: string) {
  const output = yield* Process.repositoryGit(repository, ["for-each-ref", "--format=%(refname)", workspaceRefPrefix(workspaceId)]);
  const refs = Arr.filter(Str.split(output, "\n"), Str.isNonEmpty);
  if (refs.length === 0) return;
  const deletions = Arr.map(refs, (ref) => `delete ${ref}\n`);
  yield* Process.repositoryGit(repository, ["update-ref", "--stdin"], { stdin: new TextEncoder().encode(Arr.join(deletions, "")) });
});

export const treeOf = (repository: string, revision: string) =>
  Process.repositoryGit(repository, ["rev-parse", "--verify", "--end-of-options", `${revision}^{tree}`]).pipe(Effect.flatMap(Process.oid));

/** Whether a stored tree or commit holds anything at or below `name`. */
const treeHolds = (repository: string, tree: string, name: string) =>
  Process.repositoryGit(repository, ["ls-tree", "--name-only", tree, "--", `:(literal)${name}`]).pipe(Effect.map((output) => output !== ""));

/** Every entry's mode by path. */
export const treeEntries = Effect.fn("GitCapture.treeEntries")(function* (repository: string, tree: string) {
  const lines = yield* Process.repositoryGitFields(repository, ["ls-tree", "-r", "-z", "--full-tree", tree]);
  return new Map(
    Arr.map(lines, (line) => {
      const tab = indexOfFrom(line, "\t", 0);
      const [mode] = Str.split(Fn.pipe(line, Str.slice(0, tab)), " ");
      return [Fn.pipe(line, Str.slice(tab + 1)), mode] as const;
    }),
  );
});

export const captureSource = (record: WorkspaceRecord) => captureTree(record.handle.sourceRoot, record.handle.artifactRoot, sourceLeftOut);

/**
 * Leave out included files unless the checked-out tree itself carries them (a test tree whose parent files started tracking one). No capture can publish a
 * private copy.
 */
export const captureWorker = Effect.fn("GitCapture.captureWorker")(function* (
  record: WorkspaceRecord,
  root: string = Store.worker(record),
  checkedOut: string = record.baseline,
) {
  const paths = record.includedPaths ?? [];
  if (paths.length === 0) return yield* captureTree(root, record.handle.artifactRoot, workerLeftOut);
  const literals = Arr.map(paths, (name) => `:(literal)${name}`);
  const held = new Set(
    yield* Process.repositoryGitFields(record.repository, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", checkedOut, "--", ...literals]),
  );
  const excluded = Arr.filter(paths, (name) => !held.has(name));
  return yield* captureTree(root, record.handle.artifactRoot, workerLeftOut, excluded);
});

export const captureParent = Effect.fn("GitCapture.captureParent")(function* (record: WorkspaceRecord, purpose: "baseline" | "parent") {
  const identity = yield* sourceIdentity(record.handle.sourceRoot);
  const { tree } = yield* captureSource(record);
  const commit = yield* commitTree(record.repository, tree, identity.commit, purpose);
  return { identity, tree, commit };
});

/** A baseline must contain the session directory and span no branch or index change. */
export const snapshotBaseline = Effect.fn("GitCapture.snapshotBaseline")(function* (record: WorkspaceRecord, operation: "create" | "rebase") {
  const { sourceRoot } = record.handle;
  const { repository } = record;
  const { identity, commit: parent } = yield* captureParent(record, "baseline");
  const relative = Store.workspaceSubdirectory(record);
  if (relative !== "" && !(yield* treeHolds(repository, parent, relative))) {
    return yield* operation === "create"
      ? Process.workspaceRefusal("create", "The session directory has no files a workspace can capture.", {
          path: relative,
          rule: "the session directory must hold a tracked file or an untracked one Git doesn't ignore; empty and ignored directories are never part of a workspace",
          remedy: "Start Pi in a directory with tracked or source files, such as the repository root, or use the shared-checkout writer mode.",
        })
      : Process.workspaceRefusal("rebase", "The session directory has no files in the parent's current checkout.", {
          path: relative,
          rule: "the rebuilt worker must still hold the session directory",
          remedy: "Revise without rebase, or discard this workspace.",
          agentRemedy: true,
        });
  }
  const after = yield* sourceIdentity(sourceRoot);
  if (after.head !== identity.head || after.index !== identity.index)
    return yield* Process.workspaceFailure(
      operation,
      operation === "create" ? "Source branch or index changed during snapshot acquisition." : "Source changed during snapshot acquisition.",
    );
  return parent;
});

export type ChangedEntry = Readonly<{ path: string; from: string; to: string; fromObject: string; toObject: string }>;

/** The paths that differ between two stored trees, with each side's mode and object. */
export const changedEntries = (repository: string, base: string, next: string) =>
  Process.repositoryGitFields(repository, ["diff-tree", "-r", "-z", "--no-renames", base, next]).pipe(
    Effect.map((fields) => {
      // Each pair is a raw diff header and path. Absent sides have mode 000000 and a zero object.
      const entries: ChangedEntry[] = [];
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const [from, to = "", fromObject = "", toObject = ""] = Str.split(Fn.pipe(fields[i] ?? "", Str.slice(1)), " ");
        entries.push({ path: fields[i + 1] ?? "", from, to, fromObject, toObject });
      }
      return entries;
    }),
  );

/** Changed paths between two stored trees, in Git's order. */
export const changedPaths = (repository: string, from: string, to: string) =>
  changedEntries(repository, from, to).pipe(Effect.map((entries) => Arr.map(entries, (entry) => entry.path)));

export const ABSENT_MODE = "000000";

/** One `--numstat -z` line as a diffstat file, its change kind read from both sides' modes. */
const numstatFile = (line: string, modes: ReadonlyMap<string, ChangedEntry>): WorkspaceDiffStatFile => {
  const [added, deleted = "", ...rest] = Str.split(line, "\t");
  const name = Arr.join(rest, "\t");
  const entry = modes.get(name);
  const before = entry?.from ?? ABSENT_MODE;
  const after = entry?.to ?? ABSENT_MODE;
  const binary = added === "-";
  return {
    path: name,
    change: before === ABSENT_MODE ? "added" : after === ABSENT_MODE ? "deleted" : "modified",
    binary,
    addedLines: binary ? 0 : Number(added),
    deletedLines: binary ? 0 : Number(deleted),
    ...(before !== ABSENT_MODE && after !== ABSENT_MODE && before !== after && { modeChange: { from: before, to: after } }),
  };
};

// Neither review stats nor the patch can use external diff tools or converted text.
const RAW_DIFF = ["--no-ext-diff", "--no-textconv"];
const PATCH_FORMAT = ["--binary", "--full-index", ...RAW_DIFF, "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

/** Git's line counts for each path that differs between two stored trees. */
export const diffStat = Effect.fn("GitCapture.diffStat")(function* (repository: string, from: string, to: string) {
  const modes = new Map(Arr.map(yield* changedEntries(repository, from, to), (entry) => [entry.path, entry]));
  const lines = yield* Process.repositoryGitFields(repository, ["diff-tree", "-r", "-z", "--numstat", "--no-renames", ...RAW_DIFF, from, to]);
  return Arr.map(lines, (line) => numstatFile(line, modes));
});

/**
 * Git's stdout reaches us decoded as UTF-8, which would silently replace the bytes of a text file that isn't UTF-8, so a patch goes through a private file,
 * bounded like a revision's. Plumbing with explicit prefixes keeps the user's diff settings out of a patch `git apply` reads back.
 */
export const patchBytes = Effect.fn("GitWorktreePatch.patchBytes")(function* (
  registry: string,
  record: WorkspaceRecord,
  commit: string,
  operation: "freeze" | "rebase",
) {
  const output = path.join(record.handle.artifactRoot, `${yield* Store.newWorkspaceId}.diff`);
  return yield* Effect.gen(function* () {
    yield* Process.repositoryGit(record.repository, ["diff-tree", "-r", "-p", ...PATCH_FORMAT, `--output=${output}`, record.baseline, commit]);
    const size = (yield* Process.workspaceIO(operation, () => fs.lstat(output))).size;
    if (size > Store.MAX_REVISION_DIFF_BYTES) return yield* Process.workspaceFailure(operation, "The proposal's patch is too large.");
    const bytes = yield* Process.workspaceIO(operation, () => fs.readFile(output));
    if (operation === "freeze") yield* Store.commitRevisionDiff(registry, record.handle.workspaceId, output);
    return bytes;
  }).pipe(Effect.ensuring(Process.workspaceIO(operation, () => fs.rm(output, { force: true })).pipe(Effect.ignore)));
});

/**
 * Review pages are text. Bytes that aren't UTF-8, as in a changed Latin-1 file, show as replacement characters there; preparation applies the stored patch's
 * exact bytes.
 */
const revisionText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

// A checkout leaves a submodule's own repository alone, so freeze refuses submodules that change.
export const isSubmodule = (mode: string) => mode === "160000";

// Captures the active worker tree as the record's revision, committing its patch first.
export const freezeRecord = Effect.fn("GitWorkspaceEngine.freezeRecord")(function* (registry: string, record: WorkspaceRecord) {
  const { repository } = record;
  const snapshot = yield* captureWorker(record);
  const revisionId = yield* commitTree(repository, snapshot.tree, record.baseline, "revision");
  yield* setWorkspaceRef(record, "revision", revisionId);
  const changes = yield* changedEntries(repository, record.baseline, revisionId);
  if (Arr.some(changes, (change) => isSubmodule(change.from) || isSubmodule(change.to)))
    return yield* Process.workspaceFailure("freeze", "Adding, removing or changing submodules is unsupported. Existing submodules must remain unchanged.");
  // The patch is kept beside the record, never inside it.
  const diff = revisionText(yield* patchBytes(registry, record, revisionId, "freeze"));
  const frozen = {
    revisionId,
    changedPaths: Arr.map(changes, (change) => change.path),
    ...(snapshot.droppedPaths.length > 0 && { uncapturedPaths: snapshot.droppedPaths }),
  };
  const { rebasedTree: _rebasedTree, ...unprovisioned } = record;
  const next: WorkspaceRecord = { ...unprovisioned, status: "frozen", revision: frozen };
  yield* Store.saveWorkspaceRecord(registry, next);
  return { record: next, revision: { ...frozen, diff } };
});

export const revisionWithDiff = Effect.fn("GitWorkspaceEngine.revisionWithDiff")(function* (registry: string, record: WorkspaceRecord) {
  const frozen = record.revision;
  if (frozen === undefined) return undefined;
  const bytes = yield* Store.readRevisionDiff(registry, record.handle.workspaceId);
  return { ...frozen, diff: revisionText(bytes) };
});
