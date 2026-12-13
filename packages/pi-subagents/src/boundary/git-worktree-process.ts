import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { type BoundedProcessError, type BoundedProcessResult } from "pi-cosmic-core/platform/process";
import { nodeFsPromises as fs, nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import { pathList } from "../workspace/diffstat.ts";
import { WorkspaceError } from "../workspace/model.ts";
import { gitInstallation, gitProcess } from "./git-installation.ts";
import { withoutGitLocalEnvironment } from "./git-local-environment.ts";
import { nodeErrorCode } from "pi-cosmic-core/platform/errors";
import { homeDisplayPath } from "../ui/display-path.ts";

export const workspaceFailure = (operation: string, message: string) => WorkspaceError.make({ operation, message });

/** Logs never include filesystem paths, Git diagnostics or hook commands/output. */
export const workspaceWarning = (message: string, error: WorkspaceError) =>
  Effect.logWarning(message).pipe(Effect.annotateLogs({ code: error.code ?? "workspace_error", cleanupUnconfirmed: error.cleanupUnconfirmed === true }));

interface WorkspaceRefusalReason {
  /** Relative to the tree being captured, when one file caused the refusal. */
  readonly path?: string;
  readonly rule: string;
  readonly remedy: string;
  /** The remedy is a step for the parent agent, which the user's view leaves out. */
  readonly agentRemedy?: boolean;
}

/** A refusal whose detail names the path, the rule that fired, and how to resolve it. */
export const workspaceRefusal = (operation: string, message: string, { path: file, rule, remedy, agentRemedy }: WorkspaceRefusalReason) =>
  WorkspaceError.make({
    operation,
    message,
    detail: Arr.join(
      [...(file === undefined ? [] : [`Path: ${JSON.stringify(homeDisplayPath(file))}`]), `Rule: ${rule}`, ...(agentRemedy ? [] : [`Remedy: ${remedy}`])],
      "\n",
    ),
    ...(agentRemedy && { remedy }),
  });
export const workspaceIO = <A>(operation: string, run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: () => workspaceFailure(operation, "A workspace filesystem operation failed.") });
export const workspaceIOIfPresent = <A>(operation: string, run: () => Promise<A>) =>
  workspaceIO(operation, () =>
    run().catch((cause: unknown) => {
      if (nodeErrorCode(cause) === "ENOENT") return undefined;
      throw cause;
    }),
  );

/** The last lines of Git's stderr, without control characters, for a failure's detail. */
const gitStderrLines = (stderr: string) =>
  Fn.pipe(
    Str.split(stderr, "\n"),
    Arr.map((line) => Str.trimEnd(Fn.pipe(line, Str.replace(/\p{Cc}/gu, " ")))),
    Arr.filter(Str.isNonEmpty),
    Arr.takeRight(12),
    Arr.map(Str.slice(0, 2000)),
  );

// The subcommand, past any leading `-c name=value` overrides and repository selection.
const gitSubcommand = (args: ReadonlyArray<string>) => {
  let index = 0;
  for (;;) {
    if (args[index] === "-c") index += 2;
    else if (Fn.pipe(args[index] ?? "", Str.startsWith("--git-dir="))) index += 1;
    else return args[index] ?? "";
  }
};

/** Paths as `-z --stdin` input: each one ends with NUL. */
export const nulTerminated = (lines: ReadonlyArray<string>) => new TextEncoder().encode(lines.length === 0 ? "" : `${Arr.join(lines, "\0")}\0`);

export type GitResult = BoundedProcessResult;

export interface GitOptions {
  readonly stdin?: Uint8Array;
  /** Extra variables, such as a temporary `GIT_INDEX_FILE` that keeps the real index untouched. */
  readonly environment?: Readonly<Record<string, string>>;
  /** Defaults to two minutes; checkouts of large trees may need longer. */
  readonly timeoutMillis?: number;
}

/** Checking out large trees or files runs every filter, such as Git LFS, so it may take a while. */
export const CHECKOUT_TIMEOUT_MILLIS = 10 * 60 * 1000;

// Workspaces run in the user's repository with the user's system and global configuration, so
// filters such as Git LFS behave like a normal checkout. Only what could run user code
// unexpectedly, sign, rewrite the repository in the background, or recurse into submodules is
// switched off; repository-local variables never aim a call elsewhere. A split index would write
// a shared index for each temporary index into the user's Git directory.
const HARDENED_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.splitIndex=false",
  "commit.gpgSign=false",
  "submodule.recurse=false",
  "gc.auto=0",
  "diff.external=",
];

const gitEnvironment = (options: GitOptions | undefined) => ({
  ...withoutGitLocalEnvironment(process.env),
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "Pi workspace",
  GIT_AUTHOR_EMAIL: "workspace@invalid",
  GIT_COMMITTER_NAME: "Pi workspace",
  GIT_COMMITTER_EMAIL: "workspace@invalid",
  ...options?.environment,
});

/** Git that never started left nothing behind; any later read failure leaves its detached group unconfirmed, so its artifacts are kept for recovery. */
export const gitRunFailure = (error: BoundedProcessError) =>
  WorkspaceError.make({
    operation: "git",
    message: error.operation === "spawn" ? "Git couldn't be started." : "Git couldn't be run; no automatic retry is safe.",
    cleanupUnconfirmed: error.operation !== "spawn",
  });

/** Runs Git and returns its result whatever its exit status; fails only when Git can't run. */
export const gitResult = (cwd: string, args: ReadonlyArray<string>, options?: GitOptions) =>
  gitInstallation.pipe(
    Effect.flatMap((installation) => {
      let uncertain = false;
      return gitProcess({
        onCleanup: (confirmed) => {
          uncertain = !confirmed;
        },
        executable: installation.executable,
        args: ["--no-pager", ...Arr.flatMap(HARDENED_CONFIG, (setting) => ["-c", setting]), ...args],
        cwd,
        environment: gitEnvironment(options),
        ...(options?.stdin && { stdin: options.stdin }),
        stdoutLimitBytes: 48 * 1024 * 1024,
        timeoutMillis: options?.timeoutMillis ?? 120_000,
      }).pipe(
        Effect.mapError(gitRunFailure),
        // Interruption skips the Git result. Add the runner's final cleanup evidence to
        // the interrupt cause so every enclosing rollback sees it before removing files.
        Effect.onInterrupt(() =>
          uncertain
            ? Effect.fail(
                WorkspaceError.make({ operation: "git", message: "Git cleanup could not be confirmed after cancellation.", cleanupUnconfirmed: true }),
              )
            : Effect.void,
        ),
      );
    }),
  );

export const gitSucceeded = (result: GitResult) => result.code === 0 && !result.timedOut && !result.overflowed && !result.cleanupUnconfirmed;

/** Says what failed without claiming what happened to workspace artifacts, which the caller decides; only uncertain process cleanup retains them for recovery. */
export const gitFailure = (args: ReadonlyArray<string>, result: GitResult) => {
  const command = `git ${gitSubcommand(args)}`;
  const stderr = gitStderrLines(result.stderr);
  const message = result.cleanupUnconfirmed
    ? `A Git process's cleanup is uncertain (${command}); workspace artifacts were retained for recovery.`
    : result.timedOut
      ? `Git timed out (${command}).`
      : result.overflowed
        ? `Git produced more output than a workspace allows (${command}).`
        : `Git failed (${command}).`;
  return WorkspaceError.make({
    operation: "git",
    message,
    ...(stderr.length > 0 && { detail: `Git reported:\n${Arr.join(stderr, "\n")}` }),
    ...(result.cleanupUnconfirmed && { cleanupUnconfirmed: true }),
  });
};

/** Names up to five paths, then how many more there are. */
export const listedPaths = (paths: ReadonlyArray<string>) =>
  pathList(
    Arr.map(paths, (name) => JSON.stringify(name)),
    5,
  );

/**
 * The changed paths `git apply --check` reported conflicts for. Git names each in an `error:` line, such as `patch failed: <path>:<line>` or `<path>: already
 * exists in working directory`.
 */
export const applyConflict = (result: GitResult, changedPaths: ReadonlyArray<string>, operation: "rebase" | "prepare" = "prepare") => {
  const stderr = gitStderrLines(result.stderr);
  // Rebase reports only direct errors in Git's diagnostic tail. Prepare also names
  // failed hunks anywhere in stderr.
  const errors = operation === "rebase" ? stderr : Str.split(result.stderr, "\n");
  const paths = Arr.filter(changedPaths, (name) =>
    Arr.some(
      errors,
      (line) =>
        Fn.pipe(line, Str.startsWith(`error: ${name}: `)) || (operation === "prepare" && Fn.pipe(line, Str.startsWith(`error: patch failed: ${name}:`))),
    ),
  );
  const listed = (label: string) => [
    ...(paths.length > 0 ? [`${label}: ${listedPaths(paths)}`] : []),
    ...(stderr.length > 0 ? [`Git reported:\n${Arr.join(stderr, "\n")}`] : []),
  ];
  if (operation === "rebase")
    return WorkspaceError.make({
      operation: "rebase",
      code: "workspace_rebase_refused",
      message: "The previous changes can't be reapplied to the parent's current files.",
      detail: Arr.join(
        [
          ...listed("Unmergeable"),
          "Rule: a rebase reapplies every change with a three-way merge, which can't resolve a file the parent deleted, added, or turned binary, or overwrite an untracked or ignored worker file",
          "Nothing was changed; the workspace keeps its worker tree and revision.",
        ],
        "\n",
      ),
      remedy: "revise without rebase, or apply the proposal and start a new writer from the current checkout.",
    });
  return WorkspaceError.make({
    operation: "prepare",
    code: "workspace_conflict",
    message:
      paths.length === 1
        ? "The proposal conflicts with a parent file."
        : paths.length > 1
          ? `The proposal conflicts with ${paths.length} parent files.`
          : "The proposal conflicts with the parent's files.",
    detail: Arr.join([...listed("Conflicting"), "Nothing was changed, and the preparation tree was removed."], "\n"),
    remedy: "reconcile the conflicting parent files and prepare again, or discard this workspace and start a writer from the current checkout.",
  });
};

export const git = (cwd: string, args: ReadonlyArray<string>, options?: GitOptions) =>
  gitResult(cwd, args, options).pipe(
    Effect.flatMap((result) => (gitSucceeded(result) ? Effect.succeed(result.stdout) : Effect.fail(gitFailure(args, result)))),
  );

export const gitFields = (cwd: string, args: ReadonlyArray<string>, options?: GitOptions) =>
  git(cwd, args, options).pipe(Effect.map((output) => Arr.filter(Str.split(output, "\0"), Str.isNonEmpty)));

// As a bare repository, so a command that would touch a working tree fails instead of treating
// the Git directory as one.
const inRepository =
  <A>(run: (...parameters: Parameters<typeof git>) => A) =>
  (repository: string, args: ReadonlyArray<string>, options?: GitOptions) =>
    run(repository, ["-c", "core.bare=true", `--git-dir=${repository}`, ...args], options);

/** Runs Git on the repository's common directory alone, never on a working tree. */
export const repositoryGit = inRepository(git);
export const repositoryGitResult = inRepository(gitResult);
export const repositoryGitFields = inRepository(gitFields);

export const isSharedOrForeign = (stat: { readonly mode: number; readonly uid: number }) =>
  (stat.mode & 0o077) !== 0 || (process.getuid !== undefined && stat.uid !== process.getuid());

export const cleanupUnconfirmed = <A>(exit: Exit.Exit<A, WorkspaceError>) =>
  Exit.isFailure(exit) && exit.cause.reasons.some((reason) => Cause.isFailReason(reason) && reason.error.cleanupUnconfirmed);

/**
 * Git needs an absent index path and can also leave an adjacent lockfile. Claim a private directory rather than guessing which files we own from their names.
 * Keep the directory if a process may still be using it.
 */
export const withWorkspaceScratch = <A, R>(
  root: string,
  name: "index" | "saved.index" | "patch.diff" | "record.tmp",
  use: (file: string) => Effect.Effect<A, WorkspaceError, R>,
) =>
  Effect.acquireUseRelease(
    workspaceIO("scratch", () => fs.mkdtemp(path.join(root, ".scratch-"))),
    (directory) => use(path.join(directory, name)),
    (directory, exit) =>
      cleanupUnconfirmed(exit)
        ? Effect.void
        : workspaceIO("scratch", () => fs.rm(directory, { recursive: true, force: true })).pipe(
            Effect.catch((error) => workspaceWarning("Workspace scratch files could not be removed.", error)),
          ),
  );

export const writeWorkspaceFile = (target: string, bytes: Uint8Array, mode: number) =>
  Effect.acquireUseRelease(
    workspaceIO("write", () => fs.open(target, "wx", mode)),
    (file) =>
      Effect.gen(function* () {
        yield* workspaceIO("write", () => file.writeFile(bytes));
        yield* workspaceIO("write", () => file.chmod(mode));
        yield* workspaceIO("write", () => file.sync());
      }),
    (file) => workspaceIO("close", () => file.close()).pipe(Effect.catch((error) => workspaceWarning("A workspace file could not be closed.", error))),
  );

export const oid = (text: string) =>
  /^(?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/u.test(text)
    ? Effect.succeed(Str.trim(text))
    : Effect.fail(workspaceFailure("git", "Unsupported Git object identifier."));

export const syncWorkspaceDirectory = (directory: string) =>
  Effect.acquireUseRelease(
    workspaceIO("registry", () => fs.open(directory, "r")),
    (handle) => workspaceIO("registry", () => handle.sync()),
    (handle) =>
      workspaceIO("registry", () => handle.close()).pipe(Effect.catch((error) => workspaceWarning("A workspace directory could not be closed.", error))),
  );

export const checkDirectory = Effect.fn("GitWorktreeProcess.checkDirectory")(function* (directory: string, mode: boolean | "initialize" = false) {
  const absolute = path.resolve(directory);
  const parts = Arr.filter(Str.split(Fn.pipe(absolute, Str.slice(path.parse(absolute).root.length)), path.sep), Str.isNonEmpty);
  let current = path.parse(absolute).root;
  for (const part of parts) {
    const parent = current;
    current = path.join(current, part);
    const registry = mode === "initialize";
    const stat = yield* (mode ? workspaceIOIfPresent : workspaceIO)(registry ? "registry" : "path", () => fs.lstat(current));
    if (!stat) {
      if (!registry) return absolute;
      // A concurrent creator can win. Store initialization rechecks every component.
      yield* workspaceIO("registry", () =>
        fs.mkdir(current, { mode: 0o700 }).catch((cause: unknown) => {
          if (nodeErrorCode(cause) !== "EEXIST") throw cause;
        }),
      ).pipe(Effect.andThen(syncWorkspaceDirectory(parent)), Effect.uninterruptible);
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      if (registry) return yield* workspaceFailure("registry", "Registry ancestor is not a real directory.");
      return yield* workspaceRefusal("path", "Symlink or non-directory path component is unsupported.", {
        path: current,
        rule: "every directory leading to a workspace file must be a real directory, never a symlink or file",
        remedy: "Replace the symlink or file with a real directory, or use the shared-checkout writer workspace.",
      });
    }
  }
  return absolute;
});
