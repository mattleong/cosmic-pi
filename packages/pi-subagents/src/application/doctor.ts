import { VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fn from "effect/Function";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import type { SafeFile } from "pi-cosmic-core";
import { clipText, countLabel, formatRelativeAge } from "pi-cosmic-core/display";
import type { JsonDocumentStore } from "pi-cosmic-core/platform/json-document";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import { SubagentBackendRegistry } from "../backend/service.ts";
import {
  childWarningLogPath,
  readChildWarnings,
  type ChildWarningRecord,
} from "../boundary/child-warning-log.ts";
import { hostProfileEnvironment } from "../boundary/host-profile-resolution.ts";
import { nodeExecutableProblem } from "../boundary/node-executable.ts";
import { describeWorktreeHook } from "../boundary/worktree-hook.ts";
import {
  checkoutWorktreeInclude,
  describeWorktreeInclude,
  WORKTREE_INCLUDE_RULE,
} from "../boundary/git-worktree-include.ts";
import type { ResolvedSubagentConfig } from "../config/options.ts";
import { WORKTREE_HOOK_EVENTS } from "../config/schema.ts";
import { STARTUP_PROFILE_SET_FLAG } from "../config/startup-profile-set.ts";
import {
  gitInstallationProbe,
  gitVersionSupported,
  MINIMUM_GIT_VERSION,
  type GitInstallationProbe,
} from "../boundary/git-installation.ts";
import type { InvalidCustomAgent } from "../profiles/agents.ts";
import { PROFILE_IDS, type SkippedProfileCandidate } from "../profiles/model.ts";
import {
  clause,
  resolveProfilePlan,
  type ProfileCandidateAttempt,
  type ProfileResolution,
} from "../profiles/resolve.ts";
import { SubagentProfileService } from "../profiles/service.ts";
import type { InvalidSubagentRequestError } from "../run/errors.ts";
import { homeDisplayPath } from "../ui/display-path.ts";

type DoctorStatus = "ok" | "warning" | "failed";

export interface DoctorCheck {
  readonly label: string;
  readonly status: DoctorStatus;
  readonly detail: string;
}

interface DoctorInput {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly agentDirectory: string;
  /** Undefined outside the TUI, where the Activity view never registers. */
  readonly activityViewAvailable: boolean | undefined;
  readonly projectTrusted: boolean;
}

const MINIMUM_PI_VERSION = [1, 10, 0] as const;
const PREFLIGHT_TIMEOUT = "20 seconds";

const versionAtLeast = (version: string, minimum: ReadonlyArray<number>): boolean => {
  const parts = Fn.pipe(version, Str.split(/[.-]/u), Arr.map(Number));
  for (const [index, required] of minimum.entries()) {
    const actual = parts[index] ?? 0;
    if (Number.isNaN(actual)) return false;
    if (actual !== required) return actual > required;
  }
  return true;
};

const check = (label: string, status: DoctorStatus, detail: string): DoctorCheck => ({
  label,
  status,
  detail,
});

const attemptKey = (attempt: ProfileCandidateAttempt): string =>
  Arr.join([attempt.model, attempt.effectiveContext, attempt.writeIntent, attempt.effort], "|");

const ROUTE_PROBE_CONCURRENCY = 4;

interface RouteCheck {
  readonly label: string;
  readonly plan: ProfileResolution;
  readonly prefix: string;
}

/**
 * A route Pi has no model for because none of its candidates is known or signed in: each model,
 * then how to sign in to its provider, such as `run /login openai-codex`.
 */
const unknownModelsDetail = (
  skipped: ReadonlyArray<SkippedProfileCandidate>,
): string | undefined => {
  if (skipped.length === 0 || !Arr.every(skipped, (entry) => entry.code === "pi_model_unknown"))
    return undefined;
  const models = Arr.dedupe(Arr.map(skipped, (entry) => entry.candidate.model));
  const providers = Arr.dedupe(
    Arr.filterMap(models, (model) => {
      const [provider, ...rest] = Str.split(model, "/");
      return rest.length > 0 && provider ? Result.succeed(provider) : Result.failVoid;
    }),
  );
  const login = Arr.join(
    Arr.map(providers, (provider) => `/login ${provider}`),
    " or ",
  );
  return `Pi doesn't know ${Arr.join(models, ", ")} or isn't signed in to ${models.length === 1 ? "its" : "their"} provider; ${login ? `run ${login}, or ` : ""}check the model name`;
};

const routeOutcome = (
  { label, plan, prefix }: RouteCheck,
  failures: ReadonlyMap<string, string | undefined>,
): DoctorCheck => {
  if (plan.kind === "failed") {
    const unknown = unknownModelsDetail(plan.skippedCandidates);
    return check(label, "failed", `${prefix}${unknown ?? plan.problem}`);
  }
  const [first] = plan.attempts;
  if (!first) return check(label, "failed", "no eligible route");
  const failure = failures.get(attemptKey(first));
  const fallbacks = plan.attempts.length - 1;
  return failure === undefined
    ? check(
        label,
        "ok",
        `${prefix}${first.model}${fallbacks > 0 ? ` (+${countLabel(fallbacks, "fallback")})` : ""}`,
      )
    : check(
        label,
        fallbacks > 0 ? "warning" : "failed",
        `${prefix}${first.model}: ${clause(failure)}${fallbacks > 0 ? "; a fallback will be tried" : ""}`,
      );
};

/**
 * Checks what a subagent launch depends on, each check independently: Pi's version, saved
 * configuration, the readiness of every profile's first eligible route, private state, the
 * warnings subagents recently reported, and optional companions. It launches nothing. A retired session fails the
 * whole report.
 */
export const runSubagentDoctor = Effect.fn("SubagentDoctor.run")(function* (
  input: DoctorInput,
): Effect.fn.Return<
  ReadonlyArray<DoctorCheck>,
  InvalidSubagentRequestError,
  | SubagentProfileService
  | SubagentBackendRegistry
  | SafeFile
  | FileSystem.FileSystem
  | JsonDocumentStore
> {
  const profiles = yield* SubagentProfileService;
  const backends = yield* SubagentBackendRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const nodeProblem = yield* nodeExecutableProblem();
  const checks: DoctorCheck[] = [
    versionAtLeast(VERSION, MINIMUM_PI_VERSION)
      ? check("Pi", "ok", `version ${VERSION}`)
      : check(
          "Pi",
          "failed",
          `version ${VERSION}; subagents need ${Arr.join(Arr.map(MINIMUM_PI_VERSION, String), ".")} or later`,
        ),
    nodeProblem
      ? check("Node", "failed", nodeProblem)
      : check("Node", "ok", formatDisplayPath(process.execPath, input.ctx.cwd)),
  ];

  const snapshot = yield* profiles.capture;
  const config = snapshot.effectiveConfig;
  const setName =
    config.currentProfileSet.scope === "builtin"
      ? "built-in routes"
      : `${config.currentProfileSet.name ?? "unnamed"} (${config.currentProfileSet.scope})`;
  checks.push(
    config.diagnostics.length === 0
      ? check("Configuration", "ok", `profile set ${setName}`)
      : check(
          "Configuration",
          "warning",
          `profile set ${setName}; invalid fields (ignored, clamped, or set to their safest value): ${Arr.join(config.diagnostics, ", ")}`,
        ),
    ...(config.startupProfileSetIssue === undefined
      ? []
      : [
          check(
            "Startup profile set",
            "warning",
            `--${STARTUP_PROFILE_SET_FLAG} ignored; ${config.startupProfileSetIssue}`,
          ),
        ]),
    input.projectTrusted
      ? check("Project settings", "ok", "trusted; project configuration applies")
      : check(
          "Project settings",
          "warning",
          "project is not trusted; its configuration is ignored",
        ),
  );

  const environment = yield* hostProfileEnvironment(input.pi, input.ctx);
  const routes: ReadonlyArray<RouteCheck> = [
    ...Arr.map(PROFILE_IDS, (id) => ({
      label: `Profile ${id}`,
      plan: resolveProfilePlan(id, config, environment),
      prefix: "",
    })),
    ...Arr.map(config.agents, (agent) => ({
      label: `Agent ${agent.name}`,
      plan: resolveProfilePlan(agent.profile, config, environment, agent),
      prefix: `${agent.source} · profile ${agent.profile} · `,
    })),
  ];
  // Profiles often share a route; each distinct first route is probed once.
  const probes = new Map<string, ProfileCandidateAttempt>();
  for (const { plan } of routes) {
    if (plan.kind === "failed") continue;
    const [first] = plan.attempts;
    if (first && !probes.has(attemptKey(first))) probes.set(attemptKey(first), first);
  }
  const failures = new Map(
    yield* Effect.forEach(
      probes,
      ([key, attempt]) =>
        readinessFailure(backends, attempt.model).pipe(
          Effect.map((failure) => [key, failure] as const),
        ),
      { concurrency: ROUTE_PROBE_CONCURRENCY },
    ),
  );
  checks.push(...Arr.map(routes, (route) => routeOutcome(route, failures)));
  checks.push(...Arr.map(config.invalidAgents, (invalid) => invalidAgentCheck(invalid, config)));

  const writable = yield* fileSystem.access(input.agentDirectory, { writable: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  const agentDirectory = formatDisplayPath(input.agentDirectory, input.ctx.cwd);
  checks.push(
    writable
      ? check("Private state", "ok", agentDirectory)
      : check("Private state", "failed", `${agentDirectory} is not writable`),
    childWarningsCheck(
      yield* readChildWarnings(input.agentDirectory),
      homeDisplayPath(childWarningLogPath(input.agentDirectory)),
      yield* Clock.currentTimeMillis,
    ),
  );
  for (const event of WORKTREE_HOOK_EVENTS) {
    const hooks = config.hooks[event];
    const invalid = event === "WorktreeCreate" ? config.hooks.invalidWorktreeCreate : [];
    checks.push(
      invalid.length > 0
        ? check(
            `${event} hooks`,
            "failed",
            `invalid declarations (${Arr.join(invalid, ", ")}); worktree setup fails until they are fixed`,
          )
        : check(
            `${event} hooks`,
            "ok",
            hooks.length === 0
              ? "none"
              : Fn.pipe(
                  hooks,
                  Arr.map((hook) => `${hook.scope}: ${describeWorktreeHook(hook)}`),
                  Arr.join("; "),
                ),
          ),
    );
  }
  checks.push(yield* worktreeIncludeCheck(input.ctx.cwd));
  checks.push(gitProbeCheck(yield* gitInstallationProbe, input.ctx.cwd));
  if (input.activityViewAvailable !== undefined)
    checks.push(
      input.activityViewAvailable
        ? check("Activity view", "ok", "shared Activity manager available")
        : check(
            "Activity view",
            "warning",
            "unavailable; install pi-cosmic-ui so /subagents can open",
          ),
    );
  return checks;
});

const RECENT_WARNING_MILLIS = 7 * 24 * 60 * 60 * 1000;
const WARNING_PREVIEW_CHARS = 160;
const receivedAt = (at: string): number =>
  Option.match(DateTime.make(at), { onNone: () => 0, onSome: DateTime.toEpochMillis });

/**
 * A summary of the warnings subagents reported: how many arrived in the last week, and the latest
 * with its run's route, so a recurring harness or environment problem shows here. The file holds
 * every kept warning.
 */
export const childWarningsCheck = (
  record: ChildWarningRecord,
  file: string,
  now: number,
): DoctorCheck => {
  const label = "Subagent warnings";
  if (record.kind === "unreadable")
    return check(
      label,
      "warning",
      `${file} can't be read, so new warnings aren't saved; remove it to start a new record`,
    );
  const recent = Arr.filter(
    record.entries,
    (entry) => now - receivedAt(entry.at) <= RECENT_WARNING_MILLIS,
  );
  const latest = Arr.last(recent);
  if (Option.isNone(latest)) {
    const older = record.entries.length;
    return check(
      label,
      "ok",
      older === 0
        ? "none recorded"
        : `none in the last 7 days; ${countLabel(older, "older warning")} in ${file}`,
    );
  }
  const entry = latest.value;
  const route = Arr.join(
    Arr.filter([entry.agent ?? entry.profile, entry.model], (part) => part !== undefined),
    " on ",
  );
  return check(
    label,
    "warning",
    `${countLabel(recent.length, "warning")} in the last 7 days; latest ${formatRelativeAge(now - receivedAt(entry.at))} from ${route}: ${clipText(entry.warning, WARNING_PREVIEW_CHARS)}; all in ${file}`,
  );
};

/** An agent entry, or a whole `agents` object, that can't decode, and the file to repair. */
export const invalidAgentCheck = (
  invalid: InvalidCustomAgent,
  config: Pick<ResolvedSubagentConfig, "globalConfigPath" | "projectConfigPath">,
): DoctorCheck => {
  const file = homeDisplayPath(
    invalid.scope === "project" ? config.projectConfigPath : config.globalConfigPath,
  );
  return invalid.name === undefined
    ? check(
        `Agents (${invalid.scope})`,
        "failed",
        `invalid agents object, so none of its agents can start until you repair ${file}`,
      )
    : check(
        `Agent ${invalid.name}`,
        "failed",
        `invalid ${invalid.scope} entry, so it can't start until you repair ${file}`,
      );
};

// Creation reads the same file, so a file it would refuse warns here.
const worktreeIncludeCheck = (cwd: string): Effect.Effect<DoctorCheck, never, SafeFile> =>
  checkoutWorktreeInclude(cwd).pipe(
    Effect.map((patterns) =>
      patterns === undefined || patterns.length === 0
        ? check(".worktreeinclude", "ok", "none; isolated trees get no ignored or credential files")
        : check(".worktreeinclude", "ok", describeWorktreeInclude(patterns)),
    ),
    Effect.orElseSucceed(() =>
      check(
        ".worktreeinclude",
        "warning",
        `unreadable, so isolated writers can't start; it must be ${WORKTREE_INCLUDE_RULE}`,
      ),
    ),
  );

/**
 * The Git row for what a probe found. Isolated (worktree) writers need Git; shared-checkout writers
 * don't, so problems are warnings.
 */
export const gitProbeCheck = (probe: GitInstallationProbe, cwd: string): DoctorCheck => {
  const needed = `isolated writers need ${Arr.join(Arr.map(MINIMUM_GIT_VERSION, String), ".")} or later`;
  return Match.value(probe).pipe(
    Match.when({ kind: "missing" }, () =>
      check("Git", "warning", `not found in /usr/bin or on PATH; ${needed}`),
    ),
    Match.when({ kind: "unversioned" }, ({ executable }) =>
      check(
        "Git",
        "warning",
        `${formatDisplayPath(executable, cwd)} didn't report its version; ${needed}`,
      ),
    ),
    Match.when({ kind: "found" }, ({ installation }) => {
      const at = `${installation.version} at ${formatDisplayPath(installation.executable, cwd)}`;
      return gitVersionSupported(installation.version)
        ? check("Git", "ok", at)
        : check("Git", "warning", `${at}; ${needed}`);
    }),
    Match.exhaustive,
  );
};

// Readiness runs the same preflight a launch does, bounded so a hung check can't stall the report.
const readinessFailure = (
  backends: SubagentBackendRegistry["Service"],
  model: string,
): Effect.Effect<string | undefined> =>
  backends.preflight(model).pipe(
    Effect.as(undefined),
    // The panel reads as a person would; the message already says what to do.
    Effect.catch((error) => Effect.succeed(error.message)),
    Effect.timeoutOption(PREFLIGHT_TIMEOUT),
    Effect.map(Option.getOrElse(() => "readiness check timed out")),
  );
