import * as Effect from "effect/Effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { hasControlCharacter } from "pi-cosmic-core/security";
import { runBoundedProcessNode } from "pi-cosmic-core/platform/process";
import { nodeFsConstants, nodeFsPromises as fs, nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import { WorkspaceError } from "../workspace/model.ts";
import { withoutGitLocalEnvironment } from "./git-local-environment.ts";
import { homeDisplayPath } from "../ui/display-path.ts";

/** Oldest Git with every option isolated workspaces use (`rev-parse --path-format`). */
export const MINIMUM_GIT_VERSION = [2, 31] as const;

interface GitInstallation {
  readonly executable: string;
  readonly version: string;
}

/** The Git a check found, or why it found none it can use. */
export type GitInstallationProbe =
  | { readonly kind: "found"; readonly installation: GitInstallation }
  | { readonly kind: "missing" }
  | { readonly kind: "unversioned"; readonly executable: string };

const PREFERRED_GIT = "/usr/bin/git";

const unavailable = (message: string, detail: string) => WorkspaceError.make({ operation: "git", message, detail });

const usablePath = (value: string): boolean => path.isAbsolute(value) && value.length <= 4096 && !hasControlCharacter(value);

const executableFile = (candidate: string) =>
  Effect.promise(() =>
    fs
      .access(candidate, nodeFsConstants.X_OK)
      .then(() => fs.stat(candidate))
      .then(
        (stat) => stat.isFile(),
        () => false,
      ),
  );
// Prefer the system Git, then the first absolute `git` on the user's PATH (NixOS has no /usr/bin/git).
const locateGit = Effect.fn("GitInstallation.locateGit")(function* (environment: NodeJS.ProcessEnv) {
  const directories = Arr.filter(Str.split(environment.PATH ?? "", path.delimiter), usablePath);
  const candidates = [PREFERRED_GIT, ...Arr.map(directories, (directory) => path.join(directory, "git"))];
  for (const candidate of new Set(candidates)) if (yield* executableFile(candidate)) return candidate;
  return undefined;
});

// The version probe and repository commands use identical group supervision.
export const gitProcess = (
  options: Omit<Parameters<typeof runBoundedProcessNode>[0], "cleanupTimeoutMillis" | "detached" | "sweepProcessTreeOnExit" | "stderrLimitBytes">,
) => runBoundedProcessNode({ ...options, stderrLimitBytes: 8192, cleanupTimeoutMillis: 2000, detached: true, sweepProcessTreeOnExit: true });

const VERSION = /^git version (\d+\.\d+(?:\.\d+)?)/u;

export const gitVersionSupported = (version: string): boolean => {
  const [major, minor = 0] = Arr.map(Str.split(version, "."), Number);
  const [requiredMajor, requiredMinor] = MINIMUM_GIT_VERSION;
  return major > requiredMajor || (major === requiredMajor && minor >= requiredMinor);
};

let resolved: GitInstallation | undefined;

/** Found once per process; a probe that found no usable Git is retried on the next use. */
export const gitInstallationProbe: Effect.Effect<GitInstallationProbe> = Effect.gen(function* () {
  if (resolved) return { kind: "found", installation: resolved } as const;
  const environment = process.env;
  const executable = yield* locateGit(environment);
  if (!executable) return { kind: "missing" } as const;
  const output = yield* gitProcess({
    executable,
    args: ["--version"],
    environment: withoutGitLocalEnvironment(environment),
    stdoutLimitBytes: 8192,
    timeoutMillis: 10_000,
  }).pipe(
    Effect.map((result) => (result.code === 0 ? result.stdout : "")),
    Effect.orElseSucceed(() => ""),
  );
  const version = VERSION.exec(output)?.[1];
  if (!version) return { kind: "unversioned", executable } as const;
  resolved = { executable, version };
  return { kind: "found", installation: resolved } as const;
});

export const gitInstallation = Effect.gen(function* () {
  const probe = yield* gitInstallationProbe;
  if (probe.kind === "found") return probe.installation;
  if (probe.kind === "missing")
    return yield* unavailable(
      "Git isn't installed, so isolated writer workspaces are unavailable.",
      `Searched ${PREFERRED_GIT} and every absolute directory on PATH. Install Git ${Arr.join(Arr.map(MINIMUM_GIT_VERSION, String), ".")} or later, or use the shared-checkout writer workspace.`,
    );
  return yield* unavailable(
    "Git didn't report its version, so isolated writer workspaces are unavailable.",
    `Executable: ${homeDisplayPath(probe.executable)}`,
  );
});

export const supportedGitInstallation = gitInstallation.pipe(
  Effect.filterOrFail(
    (installation) => gitVersionSupported(installation.version),
    (installation) =>
      unavailable(
        `Git ${installation.version} is too old for isolated writer workspaces.`,
        `Executable: ${homeDisplayPath(installation.executable)}\nIsolated writers need Git ${Arr.join(Arr.map(MINIMUM_GIT_VERSION, String), ".")} or later. Upgrade Git, or use the shared-checkout writer workspace.`,
      ),
  ),
);
