import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { WorkspaceError } from "../workspace/model.ts";
import { nodeFsPromises as fs, nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import { isStrictlyInsidePath } from "pi-cosmic-core/platform/paths";
import { hasControlCharacter } from "pi-cosmic-core/security";
import { sha256Text } from "pi-cosmic-core/security/sha256";
import * as Process from "./git-worktree-process.ts";
import { homeDisplayPath } from "../ui/display-path.ts";

const SHARED_CHECKOUT_REMEDY = "or use the shared-checkout writer workspace";

/** Refusals identify the real checkout path, and always offer the non-isolated mode. */
const sourceRefusal = (source: string, message: string, rule: string, remedy: string) =>
  Process.workspaceRefusal("source", message, { path: source, rule, remedy: `${remedy}, ${SHARED_CHECKOUT_REMEDY}.` });

const revParse = (cwd: string, args: ReadonlyArray<string>, count: number) =>
  Process.git(cwd, ["rev-parse", "--path-format=absolute", ...args]).pipe(
    Effect.flatMap((output) => {
      const lines = Str.split(Fn.pipe(output, Str.replace(/\n$/u, "")), "\n");
      return lines.length === count && Arr.every(lines, (line) => line !== "" && !hasControlCharacter(line))
        ? Effect.succeed(lines)
        : Effect.fail(Process.workspaceFailure("source", "Git reported unusable repository paths."));
    }),
  );

/** An absolute path Git keeps for the tree at `root`, such as its index or HEAD file. */
export const gitPath = (root: string, name: string) => revParse(root, ["--git-path", name], 1).pipe(Effect.map(([file]) => file));

// Git reports these states only as a failed rev-parse; probe so the refusal names the cause.
const unsupportedRepository = Effect.fn("GitRepository.unsupportedRepository")(function* (sourceCwd: string, failure: WorkspaceError) {
  const probe = yield* Effect.option(Process.git(sourceCwd, ["rev-parse", "--is-bare-repository", "--is-inside-git-dir"]));
  if (Option.isNone(probe))
    return yield* sourceRefusal(
      sourceCwd,
      "The session directory isn't in a Git checkout.",
      "isolated workspaces are linked worktrees of a Git checkout that Git accepts for the current user",
      "Start Pi inside a Git checkout you own",
    );
  const [bare, insideGitDirectory] = Str.split(probe.value, "\n");
  if (bare === "true")
    return yield* sourceRefusal(
      sourceCwd,
      "Bare repositories can't be snapshotted.",
      "isolated workspaces need a checkout with a working tree",
      "Start Pi in a checkout or linked worktree of the repository",
    );
  if (insideGitDirectory === "true")
    return yield* sourceRefusal(
      sourceCwd,
      "The session directory is inside Git's own metadata.",
      "isolated workspaces need the session directory in the checkout's working tree",
      "Start Pi in the checkout's working tree",
    );
  return yield* failure;
});

/** The commit HEAD names in the tree at `root`. */
const headCommit = (root: string) =>
  Process.git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"]).pipe(
    Effect.catchIf(
      (error) => !error.cleanupUnconfirmed,
      () =>
        sourceRefusal(
          root,
          "The repository has no commits on its current branch.",
          "isolated workspaces need HEAD to name a commit",
          "Create the first commit or check out a branch that has one",
        ),
    ),
    Effect.flatMap(Process.oid),
  );

/**
 * Resolves the checkout holding `cwd`, which may be a main or linked worktree or a submodule, and refuses repositories a workspace can't be a full linked
 * worktree of.
 */
export const inspectSource = Effect.fn("GitRepository.inspectSource")(function* (cwd: string) {
  const resolved = yield* Process.workspaceIO("source", () => fs.realpath(cwd));
  const sourceCwd = yield* Process.checkDirectory(resolved);
  const [sourceRoot, gitDirectory = "", repository = ""] = yield* revParse(sourceCwd, ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"], 3).pipe(
    Effect.catchIf(
      (error) => !error.cleanupUnconfirmed,
      (error) => unsupportedRepository(sourceCwd, error),
    ),
  );
  for (const directory of [sourceRoot, gitDirectory, repository]) yield* Process.checkDirectory(directory);
  const subdirectory = path.relative(sourceRoot, sourceCwd);
  if (subdirectory !== "" && !isStrictlyInsidePath(sourceRoot, sourceCwd))
    return yield* sourceRefusal(
      sourceCwd,
      "The session directory isn't inside its Git checkout.",
      `the session directory must be inside the checkout at ${homeDisplayPath(sourceRoot)}`,
      "Start Pi inside the checkout",
    );
  yield* headCommit(sourceRoot);
  // `git sparse-checkout disable` keeps the pattern file, so only the setting is authoritative.
  const sparse = yield* Process.git(sourceRoot, ["config", "--type=bool", "--default=false", "--get", "core.sparseCheckout"]);
  if (Str.trim(sparse) === "true")
    return yield* sourceRefusal(
      sourceRoot,
      "Sparse checkouts can't be snapshotted.",
      "isolated workspaces need every tracked file checked out (core.sparseCheckout is on)",
      "Run git sparse-checkout disable",
    );
  return { sourceRoot, sourceCwd, subdirectory, repository };
});

/**
 * What integration must find unchanged in a source tree: its HEAD (commit and branch) and the staged entries, not the index file, which `git status` rewrites
 * to refresh stat data.
 */
export const sourceIdentity = Effect.fn("GitRepository.sourceIdentity")(function* (root: string) {
  const headPath = yield* gitPath(root, "HEAD");
  const head = yield* headCommit(root);
  const branch = yield* Process.workspaceIO("source", () => fs.readFile(headPath, "utf8"));
  const staged = yield* Process.git(root, ["ls-files", "--stage", "-v", "-z"]);
  return {
    /** The commit HEAD names. */
    commit: head,
    head: `${head}\n${branch}`,
    index: sha256Text(staged),
  };
});

/**
 * Refuses when the real index of the tree at `root` marks a path in `paths` skip-worktree or assume-unchanged. Git then reads the indexed blob instead of the
 * file, so captures can't see a local edit there and integration would overwrite it.
 */
export const refuseHiddenLocalEdits = Effect.fn("GitRepository.refuseHiddenLocalEdits")(function* (
  root: string,
  operation: string,
  paths: ReadonlyArray<string>,
) {
  const selected = new Set(paths);
  // `ls-files -v` tags skip-worktree entries `S` and assume-unchanged ones in lowercase.
  const hidden = Arr.flatMap(yield* Process.gitFields(root, ["ls-files", "-v", "-z"]), (entry) => {
    const tag = Fn.pipe(entry, Str.slice(0, 1));
    const name = Fn.pipe(entry, Str.slice(2));
    return (tag === "S" || tag !== Str.toUpperCase(tag)) && selected.has(name) ? [name] : [];
  });
  if (hidden.length === 0) return undefined;
  return yield* WorkspaceError.make({
    operation,
    code: "workspace_local_override",
    message:
      hidden.length === 1
        ? "The parent index hides local edits to a file the proposal changes."
        : `The parent index hides local edits to ${hidden.length} files the proposal changes.`,
    detail: Arr.join(
      [
        `Hidden: ${Process.listedPaths(hidden)}`,
        "Rule: Git skips the files of skip-worktree and assume-unchanged entries (`git ls-files -v` tags them `S` or lowercase), so their local edits can't be checked and integration would overwrite them.",
        "Nothing was changed.",
        `Remedy: in ${homeDisplayPath(root)}, clear the bit with \`git update-index --no-skip-worktree -- <path>\` or \`git update-index --no-assume-unchanged -- <path>\`, then prepare again; or revise the workspace so the writer leaves these files unchanged.`,
      ],
      "\n",
    ),
  });
});
