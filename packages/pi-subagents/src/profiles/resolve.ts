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
  type ResolvedSubagentContextMode,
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
  type ProfileId,
  type ProfileRoute,
  type SkippedProfileCandidate,
  type SubagentSelectionSource,
} from "./model.ts";
import type { ResolvedSubagentConfig } from "../config/options.ts";
import { homeDisplayPath } from "../ui/display-path.ts";
import { formatCount } from "pi-cosmic-core/display";

export interface ProfileResolutionEnvironment {
  readonly availablePiModels: ReadonlyArray<PiCatalogModel>;
  readonly parentModel?: string | undefined;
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
  readonly contextChoice: SubagentContextMode;
  readonly effectiveContext: ResolvedSubagentContextMode;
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
   * The failure without its subject or closing period, for a row already labeled with the profile or agent, such as `disabled` or `no eligible options · Pi
   * model … does not support fast mode; change the route with /subagents profiles worker`.
   */
  readonly problem: string;
  readonly skippedCandidates: ReadonlyArray<SkippedProfileCandidate>;
}

/** Why a model can't run at an explicitly required effort, naming the efforts it does support. */
export const unsupportedEffortReason = (model: string, effort: string, supported: ReadonlyArray<string>): string =>
  `Pi model ${model} doesn't support effort ${effort} (${supported.length > 0 ? `it supports ${Arr.join(supported, ", ")}` : "it has no effort levels"}).`;

/** A sentence as a clause: without its closing period. */
export const clause = (sentence: string): string => Fn.pipe(Str.trimEnd(sentence), Str.replace(/\.$/u, ""));

export type ProfileResolution = ProfileResolutionPlan | ProfileResolutionFailure;

/** A route candidate as one launch plans it: a custom agent's overrides, then the context the launch chose, which wins over both the agent's and the route's. */
export const launchCandidate = (candidate: ProfileCandidate, agent: CustomAgent | undefined, context: SubagentContextMode | undefined): ProfileCandidate => {
  const routed = agent ? customAgentCandidate(candidate, agent) : candidate;
  return context === undefined ? routed : { ...routed, context };
};

// Each fork failure's launch sentence after the subject, and the same problem as a clause for a
// row already labeled with the profile or agent.
const FORK_FAILURES = {
  fork_context_unavailable: {
    message: "can't fork this conversation\n\nForking needs a saved session with at least one message.",
    problem: "copies this conversation, so it needs a saved session with at least one message",
  },
  fork_context_too_large: {
    message: "can't fork this conversation\n\nIt is too large for every candidate's context window.",
    problem: "copies this conversation, which is too large for every candidate's context window",
  },
} as const satisfies Record<ForkFailureCode, { readonly message: string; readonly problem: string }>;

/** The fork failure every skipped candidate shares, if they share one. */
const sharedForkFailure = (skipped: ReadonlyArray<SkippedProfileCandidate>): ForkFailureCode | undefined =>
  skipped.length === 0 ? undefined : FORK_FAILURE_CODES.find((code) => Arr.every(skipped, (candidate) => candidate.code === code));

type UnscopedProfileCandidateAttempt = Omit<ProfileCandidateAttempt, "routeSource" | "reason" | "skippedBefore">;

type CandidateResult = UnscopedProfileCandidateAttempt | SkippedProfileCandidate;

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
  profile: ProfileId,
  pinnedContext: ResolvedSubagentContextMode | undefined,
): CandidateResult => {
  const hardEffort = candidate.effort === "default" ? undefined : candidate.effort;
  const skip = (code: string, reason: string): SkippedProfileCandidate => ({ candidateIndex, candidate: skippedCandidateRoute(candidate), code, reason });
  const contextChoice = candidate.context;
  if (pinnedContext !== undefined && contextChoice !== "auto" && contextChoice !== pinnedContext)
    return skip("fallback_context_conflict", `This candidate requires ${contextChoice} context, but this launch already resolved auto to ${pinnedContext}.`);
  const requiredContext = pinnedContext ?? (contextChoice === "auto" && profile === "oracle" ? "fork" : contextChoice);
  if (requiredContext === "fork" && !environment.forkAvailable)
    return skip("fork_context_unavailable", "Copying this conversation needs a saved session with at least one message.");

  const parent = candidate.model === "parent";
  const selector = parent ? environment.parentModel : candidate.model;
  if ((parent && !selector) || selector === undefined) return skip("parent_model_missing", "No active parent model is available.");
  const resolved = resolvePiModelSelector(selector, environment.availablePiModels);
  if (resolved.kind !== "resolved") {
    const reasons = parent ? PARENT_MODEL_SKIPS : LOCAL_PI_MODEL_SKIPS;
    if (resolved.kind === "ambiguous") return skip(reasons.ambiguousCode, `${reasons.ambiguous}: ${Arr.join(resolved.candidates, ", ")}.`);
    const matches = resolved.nearMatches;
    const hint = matches.length ? `; close matches: ${Arr.join(matches, ", ")}` : "";
    return skip(reasons.unresolvedCode, `${reasons.unresolved}${hint}.`);
  }
  const { supportedEfforts, contextWindow } = resolved;
  const model = `${resolved.provider}/${resolved.id}`;
  const inherited = environment.parentContextTokens;
  const contextTooLarge = inherited !== undefined && contextWindow !== undefined && inherited > contextWindow * FORK_CONTEXT_HEADROOM;
  const knownContextSize =
    inherited !== undefined &&
    Number.isFinite(inherited) &&
    inherited >= 0 &&
    contextWindow !== undefined &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0;
  const conditionalFork = contextChoice === "auto" && (profile === "planner" || profile === "worker");
  // Only a new automatic decision compares models. Once pinned, the candidate must fit the chosen context, even if its model differs.
  const autoFork = conditionalFork && model === environment.parentModel && environment.forkAvailable && knownContextSize && !contextTooLarge;
  const effectiveContext = requiredContext === "auto" ? (autoFork ? "fork" : "fresh") : requiredContext;
  if (effectiveContext === "fork") {
    if (contextTooLarge)
      return skip(
        "fork_context_too_large",
        `Pi model ${model} has a ${formatCount(contextWindow)}-token window, too small for the ${formatCount(inherited)}-token conversation a fork inherits.`,
      );
    if (conditionalFork && !knownContextSize)
      return skip("fork_context_headroom_unknown", `Pi did not report enough context information to tell whether ${model} can inherit this conversation.`);
  }
  if (hardEffort !== undefined && supportedEfforts && !supportedEfforts.includes(hardEffort))
    return skip("pi_effort_unsupported", unsupportedEffortReason(model, hardEffort, supportedEfforts));
  const openaiFastMode = candidate.openaiFastMode ?? false;
  if (openaiFastMode && !supportsSubagentFastMode(model, openaiFastMode))
    return skip("fast_mode_unsupported", `Pi model ${model} does not support ${openaiFastMode === "ultrafast" ? "ultrafast" : "fast mode"}.`);
  return {
    source: parent ? "profile-parent-candidate" : "profile-candidate",
    candidateIndex,
    model,
    contextChoice,
    effectiveContext,
    writeIntent: candidate.writeIntent,
    openaiFastMode,
    // Only profile defaults move to the nearest supported level.
    effort: hardEffort ?? clampSubagentEffort(PROFILE_DEFINITIONS[profile].defaultEffort, supportedEfforts ?? SUBAGENT_EFFORTS),
    effortWasExplicit: hardEffort !== undefined,
  };
};

const resolveKnownProfileRoute = (
  profile: ProfileId,
  route: ProfileRoute,
  routeSource: LaunchRouteSource,
  environment: ProfileResolutionEnvironment,
  agent?: CustomAgent,
  context?: SubagentContextMode,
  pinnedContext?: ResolvedSubagentContextMode,
): ProfileResolution => {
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
    const result = resolveCandidate(launchCandidate(candidate, agent, context), candidateIndex, environment, profile, pinnedContext);
    if ("code" in result) {
      skippedCandidates.push(result);
      pendingSkipped.push(result);
      return;
    }
    attempts.push({ ...result, reason: `${subject} selected ${routeLabel} candidate ${candidateIndex + 1}.`, routeSource, skippedBefore: pendingSkipped });
    pendingSkipped = [];
  });
  if (attempts.length > 0) return { kind: "resolved", attempts, skippedCandidates, trailingSkippedCandidates: pendingSkipped };
  const forkFailure = sharedForkFailure(skippedCandidates);
  if (forkFailure)
    return {
      kind: "failed",
      code: forkFailure,
      message: `${subject} ${FORK_FAILURES[forkFailure].message}`,
      problem: FORK_FAILURES[forkFailure].problem,
      skippedCandidates,
    };
  const reasons = Arr.map(skippedCandidates, ({ reason }) => reason);
  const problems = Arr.join(["no eligible options", ...Arr.map(reasons, clause)], " · ");
  return {
    kind: "failed",
    code: "profile_no_eligible_model",
    message: Arr.join([`${subject} has no eligible candidate.`, ...reasons], " "),
    problem: `${problems}; change the route with /subagents profiles ${profile}`,
    skippedCandidates,
  };
};

/** Plans a profile route with the launch's own choice, or continues it with the context already selected by auto. */
export function resolveProfilePlan(
  profile: string,
  config: ResolvedSubagentConfig,
  environment: ProfileResolutionEnvironment,
  agent?: CustomAgent,
  context?: SubagentContextMode,
  pinnedContext?: ResolvedSubagentContextMode,
): ProfileResolution {
  if (!isProfileId(profile)) {
    const available = Arr.join(Rec.keys(config.profiles), ", ");
    return {
      kind: "failed",
      code: "profile_unknown",
      message: `Unknown subagent profile "${profile}". Available profiles: ${available}.`,
      problem: `unknown profile ${profile}; available profiles: ${available}`,
      skippedCandidates: [],
    };
  }
  const route = config.profiles[profile];
  const source = config.profileSources[profile];
  if (route.candidates.length === 0) {
    let problem = "disabled";
    let profileMessage = `Profile ${profile} is disabled and has no eligible candidate.`;
    if (source === "project-invalid" || source === "global-invalid") {
      const scope = source === "project-invalid" ? "project" : "global";
      const path = homeDisplayPath(config[`${scope}ConfigPath`]);
      problem = `invalid ${scope} route, so it can't start until you repair ${path}`;
      profileMessage = `Profile ${profile} has an ${problem}.`;
    } else if (source === "session") {
      problem = "temporarily disabled by a session override; clear it in /subagents profiles to reveal the loaded persistent route";
      profileMessage = `Profile ${profile} is ${problem}.`;
    }
    const message = agent ? `Agent ${agent.name} routes to profile ${profile}. ${profileMessage}` : profileMessage;
    return { kind: "failed", code: "profile_no_eligible_model", message, problem, skippedCandidates: [] };
  }
  return resolveKnownProfileRoute(profile, route, source, environment, agent, context, pinnedContext);
}

/** Plans a launch whose only candidate is its per-launch model override, which already carries any agent's defaults and the launch's context. */
export const resolveProfileOverridePlan = (profile: ProfileId, candidate: ProfileCandidate, environment: ProfileResolutionEnvironment): ProfileResolution =>
  resolveKnownProfileRoute(profile, { candidates: [candidate] }, "override", environment);
