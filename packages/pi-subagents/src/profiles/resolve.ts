import type { OpenAIFastMode } from "pi-better-openai/fast-models";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Match from "effect/Match";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { resolvePiModelSelector, type PiCatalogModel } from "../run/model-catalog.ts";
import {
  clampSubagentEffort,
  SUBAGENT_EFFORTS,
  type SubagentContextMode,
  type SubagentEffort,
  type SubagentWriteIntent,
} from "../domain/routing.ts";
import { customAgentCandidate, type CustomAgent } from "./agents.ts";
import { PROFILE_DEFINITIONS } from "./definitions.ts";
import {
  isProfileId,
  skippedCandidateRoute,
  supportsSubagentFastMode,
  type LaunchRouteSource,
  type ProfileCandidate,
  type ProfileDefinition,
  type ProfileId,
  type ProfileRoute,
  type SkippedProfileCandidate,
  type SubagentSelectionSource,
} from "./model.ts";
import type { ResolvedSubagentConfig } from "../config/options.ts";
import { homeDisplayPath } from "../ui/display-path.ts";
import { findOrUndefined } from "pi-cosmic-core/array";
import { formatCount } from "pi-cosmic-core/display";

interface ParentProfileModel {
  readonly model: string;
  readonly effort: SubagentEffort;
}

export interface ProfileResolutionEnvironment {
  readonly availablePiModels: ReadonlyArray<PiCatalogModel>;
  readonly parentModel?: ParentProfileModel | undefined;
  readonly parentEffort?: SubagentEffort | undefined;
  readonly forkAvailable: boolean;
  /** Tokens in the parent's context, which a forked child inherits, when Pi knows them. */
  readonly parentContextTokens?: number | undefined;
}

// A forked child needs room beyond the inherited conversation to do its own work.
const FORK_CONTEXT_HEADROOM = 0.8;

export interface ProfileCandidateAttempt {
  readonly source: SubagentSelectionSource;
  readonly routeSource: LaunchRouteSource;
  readonly candidateIndex: number;
  readonly model: string;
  readonly effectiveContext: SubagentContextMode;
  readonly writeIntent: SubagentWriteIntent;
  readonly openaiFastMode: OpenAIFastMode;
  readonly effort: SubagentEffort;
  readonly effortWasExplicit: boolean;
  readonly reason: string;
  readonly skippedBefore?: ReadonlyArray<SkippedProfileCandidate> | undefined;
}

export interface ProfileResolutionPlan {
  readonly kind: "resolved";
  readonly attempts: ReadonlyArray<ProfileCandidateAttempt>;
  readonly skippedCandidates: ReadonlyArray<SkippedProfileCandidate>;
  readonly trailingSkippedCandidates: ReadonlyArray<SkippedProfileCandidate>;
}

/** The two ways a fork can't be honoured; a fresh launch with a self-contained task avoids both. */
export const FORK_FAILURE_CODES = ["fork_context_unavailable", "fork_context_too_large"] as const;
type ForkFailureCode = (typeof FORK_FAILURE_CODES)[number];

interface ProfileResolutionFailure {
  readonly kind: "failed";
  readonly code: "profile_unknown" | "profile_no_eligible_model" | ForkFailureCode;
  readonly message: string;
  /**
   * The failure without its subject or closing period, for a row already labeled with the profile
   * or agent, such as `disabled` or `no eligible options · Pi model … does not support fast mode;
   * change the route with /subagents profiles worker`.
   */
  readonly problem: string;
  readonly skippedCandidates: ReadonlyArray<SkippedProfileCandidate>;
}

/** Why a model can't run at an explicitly required effort, naming the efforts it does support. */
export const unsupportedEffortReason = (
  model: string,
  effort: string,
  supported: ReadonlyArray<string>,
): string =>
  `Pi model ${model} doesn't support effort ${effort} (${
    supported.length > 0 ? `it supports ${Arr.join(supported, ", ")}` : "it has no effort levels"
  }).`;

/** A sentence as a clause: without its closing period. */
export const clause = (sentence: string): string =>
  Fn.pipe(Str.trimEnd(sentence), Str.replace(/\.$/u, ""));

export type ProfileResolution = ProfileResolutionPlan | ProfileResolutionFailure;

/**
 * A route candidate as one launch plans it: a custom agent's overrides, then the context the
 * launch chose, which wins over both the agent's and the route's.
 */
export const launchCandidate = (
  candidate: ProfileCandidate,
  agent: CustomAgent | undefined,
  context: SubagentContextMode | undefined,
): ProfileCandidate => {
  const routed = agent ? customAgentCandidate(candidate, agent) : candidate;
  return context === undefined ? routed : { ...routed, context };
};

// Each fork failure's launch sentence after the subject, and the same problem as a clause for a
// row already labeled with the profile or agent.
const FORK_FAILURES = {
  fork_context_unavailable: {
    message:
      "can't fork this conversation\n\nForking needs a saved session with at least one message.",
    problem: "copies this conversation, so it needs a saved session with at least one message",
  },
  fork_context_too_large: {
    message:
      "can't fork this conversation\n\nIt is too large for every candidate's context window.",
    problem: "copies this conversation, which is too large for every candidate's context window",
  },
} as const satisfies Record<
  ForkFailureCode,
  { readonly message: string; readonly problem: string }
>;

/** The fork failure every skipped candidate shares, if they share one. */
const sharedForkFailure = (
  skipped: ReadonlyArray<SkippedProfileCandidate>,
): ForkFailureCode | undefined =>
  skipped.length === 0
    ? undefined
    : findOrUndefined(FORK_FAILURE_CODES, (code) =>
        Arr.every(skipped, (candidate) => candidate.code === code),
      );

type UnscopedProfileCandidateAttempt = Omit<
  ProfileCandidateAttempt,
  "routeSource" | "reason" | "skippedBefore"
>;

interface CandidateResult {
  readonly attempt?: UnscopedProfileCandidateAttempt | undefined;
  readonly skipped?: SkippedProfileCandidate | undefined;
}

type PiModelSkips = typeof PARENT_MODEL_SKIPS | typeof LOCAL_PI_MODEL_SKIPS;

const PARENT_MODEL_SKIPS = {
  ambiguousCode: "parent_model_ambiguous",
  unresolvedCode: "parent_model_unavailable",
  ambiguous: "The parent model's name matches several Pi models",
  unresolved: "The parent model is unavailable",
} as const;

const LOCAL_PI_MODEL_SKIPS = {
  ambiguousCode: "pi_model_ambiguous",
  unresolvedCode: "pi_model_unknown",
  ambiguous: "This model name matches several Pi models",
  unresolved: "Pi doesn't know this model or isn't signed in to its provider",
} as const;

const resolveCandidate = (
  candidate: ProfileCandidate,
  candidateIndex: number,
  environment: ProfileResolutionEnvironment,
  profileDefaultEffort: SubagentEffort | undefined,
): CandidateResult => {
  const hardEffort = candidate.effort === "default" ? undefined : candidate.effort;
  const skipCandidate = (code: string, reason: string): CandidateResult => ({
    skipped: {
      candidateIndex,
      candidate: skippedCandidateRoute(candidate),
      code,
      reason,
    },
  });
  // Explicit efforts stay strict; soft defaults and the inherited parent level can name a level
  // the model lacks, so they move to the nearest one.
  const softEffort = (modelEfforts: ReadonlyArray<SubagentEffort> | undefined) =>
    clampSubagentEffort(
      profileDefaultEffort ?? environment.parentEffort ?? environment.parentModel?.effort ?? "high",
      modelEfforts ?? SUBAGENT_EFFORTS,
    );
  const accept = (
    model = candidate.model,
    modelEfforts?: ReadonlyArray<SubagentEffort>,
  ): CandidateResult => ({
    attempt: {
      source: candidate.model === "parent" ? "profile-parent-candidate" : "profile-candidate",
      candidateIndex,
      model,
      effectiveContext: candidate.context,
      writeIntent: candidate.writeIntent,
      openaiFastMode: candidate.openaiFastMode ?? false,
      effort: hardEffort ?? softEffort(modelEfforts),
      effortWasExplicit: hardEffort !== undefined,
    },
  });
  const resolvePiModel = (selector: string, skips: PiModelSkips): CandidateResult => {
    const resolved = resolvePiModelSelector(selector, environment.availablePiModels);
    if (resolved.kind !== "resolved")
      return skipCandidate(
        resolved.kind === "ambiguous" ? skips.ambiguousCode : skips.unresolvedCode,
        resolved.kind === "ambiguous"
          ? `${skips.ambiguous}: ${Arr.join(resolved.candidates, ", ")}.`
          : `${skips.unresolved}${
              resolved.nearMatches.length > 0
                ? `; close matches: ${Arr.join(resolved.nearMatches, ", ")}`
                : ""
            }.`,
      );
    const resolvedModel = `${resolved.provider}/${resolved.id}`;
    const { supportedEfforts, contextWindow } = resolved;
    const inherited = environment.parentContextTokens;
    if (
      candidate.context === "fork" &&
      inherited !== undefined &&
      contextWindow !== undefined &&
      inherited > contextWindow * FORK_CONTEXT_HEADROOM
    )
      return skipCandidate(
        "fork_context_too_large",
        `Pi model ${resolvedModel} has a ${formatCount(contextWindow)}-token window, too small for the ${formatCount(inherited)}-token conversation a fork inherits.`,
      );
    if (hardEffort !== undefined && supportedEfforts && !supportedEfforts.includes(hardEffort))
      return skipCandidate(
        "pi_effort_unsupported",
        unsupportedEffortReason(resolvedModel, hardEffort, supportedEfforts),
      );
    if (
      candidate.openaiFastMode &&
      !supportsSubagentFastMode(resolvedModel, candidate.openaiFastMode)
    )
      return skipCandidate(
        "fast_mode_unsupported",
        `Pi model ${resolvedModel} does not support ${candidate.openaiFastMode === "ultrafast" ? "ultrafast" : "fast mode"}.`,
      );
    return accept(resolvedModel, supportedEfforts);
  };

  if (candidate.context === "fork" && !environment.forkAvailable)
    return skipCandidate(
      "fork_context_unavailable",
      "Copying this conversation needs a saved session with at least one message.",
    );

  if (candidate.model === "parent") {
    const parent = environment.parentModel;
    if (!parent)
      return skipCandidate("parent_model_missing", "No active parent model is available.");
    return resolvePiModel(parent.model, PARENT_MODEL_SKIPS);
  }
  return resolvePiModel(candidate.model, LOCAL_PI_MODEL_SKIPS);
};

const resolveKnownProfileRoute = (
  profile: ProfileId,
  route: ProfileRoute,
  routeSource: LaunchRouteSource,
  environment: ProfileResolutionEnvironment,
  agent?: CustomAgent,
  context?: SubagentContextMode,
): ProfileResolution => {
  const { defaultEffort }: ProfileDefinition = PROFILE_DEFINITIONS[profile];
  const subject = agent ? `Agent ${agent.name} (profile ${profile})` : `Profile ${profile}`;
  const routeLabel = Match.value(routeSource).pipe(
    Match.when("builtin", () => "built-in route"),
    Match.when("session", () => "session override"),
    Match.when("override", () => "model override"),
    Match.orElse((source) => `${source} route`),
  );
  const attempts: ProfileCandidateAttempt[] = [];
  const skippedCandidates: SkippedProfileCandidate[] = [];
  let pendingSkipped: SkippedProfileCandidate[] = [];
  Arr.forEach(route.candidates, (candidate, candidateIndex) => {
    // An agent's and the launch's overrides apply to each candidate before planning.
    const result = resolveCandidate(
      launchCandidate(candidate, agent, context),
      candidateIndex,
      environment,
      defaultEffort,
    );
    if (result.attempt) {
      attempts.push({
        ...result.attempt,
        reason: `${subject} selected ${routeLabel} candidate ${result.attempt.candidateIndex + 1}.`,
        routeSource,
        skippedBefore: pendingSkipped,
      });
      pendingSkipped = [];
    }
    if (result.skipped) {
      skippedCandidates.push(result.skipped);
      pendingSkipped.push(result.skipped);
    }
  });
  const skippedReasons = Fn.pipe(
    skippedCandidates,
    Arr.map((candidate) => ` ${candidate.reason}`),
    Arr.join(""),
  );
  if (attempts.length > 0)
    return {
      kind: "resolved",
      attempts,
      skippedCandidates,
      trailingSkippedCandidates: pendingSkipped,
    };
  const forkFailure = sharedForkFailure(skippedCandidates);
  if (forkFailure)
    return {
      kind: "failed",
      code: forkFailure,
      message: `${subject} ${FORK_FAILURES[forkFailure].message}`,
      problem: FORK_FAILURES[forkFailure].problem,
      skippedCandidates,
    };
  return {
    kind: "failed",
    code: "profile_no_eligible_model",
    message: `${subject} has no eligible candidate.${skippedReasons}`,
    problem: `${Arr.join(
      [
        "no eligible options",
        ...Arr.map(skippedCandidates, (candidate) => clause(candidate.reason)),
      ],
      " · ",
    )}; change the route with /subagents profiles ${profile}`,
    skippedCandidates,
  };
};

/** Plans a launch on its profile's route; `context` is the launch's own choice, when it made one. */
export function resolveProfilePlan(
  profile: string,
  config: ResolvedSubagentConfig,
  environment: ProfileResolutionEnvironment,
  agent?: CustomAgent,
  context?: SubagentContextMode,
): ProfileResolution {
  if (!isProfileId(profile))
    return {
      kind: "failed",
      code: "profile_unknown",
      message: `Unknown subagent profile "${profile}". Available profiles: ${Arr.join(Rec.keys(config.profiles), ", ")}.`,
      problem: `unknown profile ${profile}; available profiles: ${Arr.join(Rec.keys(config.profiles), ", ")}`,
      skippedCandidates: [],
    };
  const route = config.profiles[profile];
  if (route.candidates.length === 0) {
    const invalid = (scope: "global" | "project", file: string): readonly [string, string] => [
      `Profile ${profile} has an invalid ${scope} route, so it can't start until you repair ${homeDisplayPath(file)}.`,
      `invalid ${scope} route, so it can't start until you repair ${homeDisplayPath(file)}`,
    ];
    const sessionRemedy = "clear it in /subagents profiles to reveal the loaded persistent route";
    // The launch's sentence, and the same problem for a row already labeled with the profile.
    const [profileMessage, problem] = Match.value(config.profileSources[profile]).pipe(
      Match.when("global-invalid", () => invalid("global", config.globalConfigPath)),
      Match.when("project-invalid", () => invalid("project", config.projectConfigPath)),
      Match.when(
        "session",
        () =>
          [
            `Profile ${profile} is temporarily disabled by a session override; ${sessionRemedy}.`,
            `temporarily disabled by a session override; ${sessionRemedy}`,
          ] as const,
      ),
      Match.orElse(
        () =>
          [`Profile ${profile} is disabled and has no eligible candidate.`, "disabled"] as const,
      ),
    );
    const message = agent
      ? `Agent ${agent.name} routes to profile ${profile}. ${profileMessage}`
      : profileMessage;
    return {
      kind: "failed",
      code: "profile_no_eligible_model",
      message,
      problem,
      skippedCandidates: [],
    };
  }
  return resolveKnownProfileRoute(
    profile,
    route,
    config.profileSources[profile],
    environment,
    agent,
    context,
  );
}

/**
 * Plans a launch whose only candidate is its per-launch model override, which already carries any
 * agent's defaults and the launch's context.
 */
export const resolveProfileOverridePlan = (
  profile: ProfileId,
  candidate: ProfileCandidate,
  environment: ProfileResolutionEnvironment,
): ProfileResolution =>
  resolveKnownProfileRoute(profile, { candidates: [candidate] }, "override", environment);
