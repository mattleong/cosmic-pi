import * as Schema from "effect/Schema";

import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { SubagentBackendRegistry } from "../backend/service.ts";
import { piChildToolSnapshot, piRootActiveToolSnapshot } from "../run/tool-policy.ts";
import { disallowedLaunchOverrideMessage, firstDisallowedLaunchOverride } from "../run/launch-validation.ts";
import { invalidRequest, subagentErrorCode, withGuidance, type InvalidSubagentRequestError } from "../run/errors.ts";
import { resolvePiModelSelector } from "../run/model-catalog.ts";
import { sanitizeName } from "../run/state.ts";
import type { WriterWorkspaceMode } from "../config/schema.ts";
import type { SubagentContextMode } from "../domain/routing.ts";
import type { RouteFallback, StartCandidate, StartSubagentRequest, SubagentParentContext } from "../run/model.ts";
import { lookupCustomAgent, type CustomAgent } from "../profiles/agents.ts";
import { PROFILE_DEFINITIONS } from "../profiles/definitions.ts";
import * as Profiles from "../profiles/model.ts";
import * as Routing from "../profiles/resolve.ts";
import { SubagentProfileService } from "../profiles/service.ts";
import type { SessionProfileSnapshot } from "../profiles/session-overrides.ts";
import { capturePiParentContext } from "./host-child-pi.ts";
import { homeDisplayPath } from "../ui/display-path.ts";

export interface SubagentProfileStartSpec {
  readonly task: string;
  readonly name?: string | undefined;
  readonly profile?: string | undefined;
  readonly agent?: string | undefined;
  readonly isolation?: WriterWorkspaceMode | undefined;
  readonly model?: Profiles.SubagentModelOverride | undefined;
  /** The launch's own context choice; absent keeps the route's, or the agent's. */
  readonly context?: SubagentContextMode | undefined;
}

export type SubagentSessionEnvironment = Readonly<{ cwd: string; projectTrusted: boolean; parentContext?: SubagentParentContext | undefined }>;

type ModelRegistry = ExtensionContext["modelRegistry"];

/**
 * Pi's context getters and extension API throw once the session is replaced or reloaded. Effects read them through this guard so a retired session fails the
 * request instead of becoming a defect.
 */
const readHost = <A>(read: () => A): Effect.Effect<A, InvalidSubagentRequestError> =>
  Effect.try({
    try: read,
    catch: () =>
      invalidRequest("host_session_unavailable", "The Pi session changed while this request was being prepared. Try again from the current session."),
  });

/** The invoking session's model, effort, and branch, read through the stale-session guard. */
export const captureHostParentContext = (pi: ExtensionAPI, ctx: ExtensionContext): Effect.Effect<SubagentParentContext, InvalidSubagentRequestError> =>
  readHost(() => capturePiParentContext(pi, ctx));

const isTransferableRuntimeApiKey = Schema.is(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8_192), Schema.isPattern(/^[^\0\r\n]*$/u)));

const resolvePiModel = Effect.fn("HostProfileResolution.resolvePiModel")(function* (
  { model: selector, effort, effortWasExplicit }: Routing.ProfileCandidateAttempt,
  registry: ModelRegistry,
) {
  const resolution = resolvePiModelSelector(
    selector,
    Arr.map(registry.getAvailable(), ({ provider, id }) => ({ provider, id })),
  );
  if (resolution.kind === "ambiguous")
    return yield* invalidRequest(
      "pi_model_ambiguous",
      `Pi model "${selector}" matches multiple authenticated providers: ${Arr.join(resolution.candidates, ", ")}. Configure one canonical provider/model value.`,
    );
  if (resolution.kind === "unknown")
    return yield* invalidRequest(
      "pi_model_unknown",
      `Profile route references unknown or unauthenticated Pi model "${selector}".${resolution.nearMatches.length > 0 ? ` Close authenticated matches: ${Arr.join(resolution.nearMatches, ", ")}.` : ""} Update the profile route and reload.`,
    );
  const modelId = `${resolution.provider}/${resolution.id}`;
  const model = registry.find(resolution.provider, resolution.id);
  if (!model || !registry.hasConfiguredAuth(model))
    return yield* invalidRequest("pi_model_unauthenticated", `Model is unavailable or unauthenticated: ${modelId}`);
  const supportedEfforts = getSupportedThinkingLevels(model);
  if (effortWasExplicit && !supportedEfforts.includes(effort))
    return yield* invalidRequest("pi_effort_unsupported", Routing.unsupportedEffortReason(modelId, effort, supportedEfforts));
  const authSource = registry.getProviderAuthStatus(model.provider).source;
  if (authSource !== "runtime") return { model: modelId };
  const auth = yield* Effect.tryPromise({
    try: () => registry.getApiKeyAndHeaders(model),
    catch: () => invalidRequest("pi_auth_resolution_failed", `Unable to resolve runtime authentication for ${modelId}.`),
  });
  if (!auth.ok || !isTransferableRuntimeApiKey(auth.apiKey))
    return yield* invalidRequest("pi_auth_unavailable", `Transferable runtime authentication is unavailable for ${modelId}.`);
  return { model: modelId, runtimeApiKey: Redacted.make(auth.apiKey, { label: "Subagent runtime API key" }) };
});

const profileEnvironment = (registry: ModelRegistry, parent: SubagentParentContext): Routing.ProfileResolutionEnvironment => ({
  availablePiModels: Arr.map(registry.getAvailable(), (model) => ({
    provider: model.provider,
    id: model.id,
    supportedEfforts: getSupportedThinkingLevels(model),
    contextWindow: model.contextWindow,
  })),
  ...(parent.contextTokens !== undefined && { parentContextTokens: parent.contextTokens }),
  ...(parent.model && { parentModel: parent.model }),
  forkAvailable: Boolean(parent.sessionFile && parent.leafId),
});

export const hostProfileEnvironment = Effect.fn("HostProfileResolution.hostProfileEnvironment")(function* (
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  parent?: SubagentParentContext,
): Effect.fn.Return<Routing.ProfileResolutionEnvironment, InvalidSubagentRequestError> {
  const captured = parent ?? (yield* captureHostParentContext(pi, ctx));
  return yield* readHost(() => profileEnvironment(ctx.modelRegistry, captured));
});

const resolveConcreteModel = Effect.fn("HostProfileResolution.resolveConcreteModel")(function* (
  attempt: Routing.ProfileCandidateAttempt,
  modelRegistry: ModelRegistry,
) {
  const registry = yield* SubagentBackendRegistry;
  const resolved = yield* resolvePiModel(attempt, modelRegistry);
  if (attempt.openaiFastMode && !Profiles.supportsSubagentFastMode(resolved.model, attempt.openaiFastMode))
    return yield* invalidRequest(
      "fast_mode_unsupported",
      `${attempt.openaiFastMode === "ultrafast" ? "Ultrafast" : "Fast mode"} is unavailable for ${resolved.model}.`,
    );
  yield* registry.preflight(resolved.model);
  return resolved;
});

const modelOverrideLabel = ({ model, effort }: Profiles.SubagentModelOverride): string => `${model}${effort === undefined ? "" : `:${effort}`}`;

/**
 * The route candidate a model override names, as a failed run's next-candidate hint writes it: the same selector and effort. An override without an effort
 * matches the selector.
 */
const overrideRouteIndex = (candidates: ReadonlyArray<Profiles.ProfileCandidate>, override: Profiles.SubagentModelOverride): number | undefined => {
  const sameModel = (candidate: Profiles.ProfileCandidate) => candidate.model === override.model;
  const exact = Arr.findFirstIndex(candidates, (candidate) => sameModel(candidate) && candidate.effort === (override.effort ?? "default"));
  return Option.getOrUndefined(Option.isSome(exact) || override.effort !== undefined ? exact : Arr.findFirstIndex(candidates, sameModel));
};

const refuse = (...args: Parameters<typeof invalidRequest>) => Effect.fail(invalidRequest(...args));

/**
 * Isolation chooses a writer's workspace. A read-only run still has write-capable tools, so a requested worktree fails closed; a shared checkout asks for
 * nothing stronger and is ignored.
 */
const readOnlyIsolation = (subject: string, fromAgent: boolean, isolation: WriterWorkspaceMode): Effect.Effect<string, InvalidSubagentRequestError> => {
  if (isolation !== "worktree")
    return Effect.succeed(`Ignored ${fromAgent ? "the agent's " : ""}isolation: ${subject} resolved read-only and shares the checkout.`);
  const rule = "A read-only run can't be isolated in a worktree.";
  return refuse(
    "isolation_requires_writer",
    fromAgent
      ? `${subject} sets worktree isolation but resolved read-only.\n\n${rule} Set the agent's writeIntent to writer, or remove its isolation.`
      : withGuidance(`${subject} resolved read-only, so it can't run in a worktree.\n\n${rule}`, "Use profile worker or a writer agent, or omit isolation."),
  );
};

/** A fork that can't be honoured fails rather than starting fresh: a child expected to know this conversation that doesn't would be silently misapplied. */
const forkFailure = (code: string, message: string): InvalidSubagentRequestError =>
  invalidRequest(code, withGuidance(message, 'Start it again with context: "fresh" and a task that carries what it needs.'));

const modelOverrideUnavailable = (
  route: string,
  override: Profiles.SubagentModelOverride,
  skipped: ReadonlyArray<Profiles.SkippedProfileCandidate>,
): InvalidSubagentRequestError => {
  // The user's copy gives each reason without the code the model's copy keeps.
  const account = (coded: boolean) =>
    `Model override ${modelOverrideLabel(override)} is unavailable\n\nAn override never falls back to the profile route.${Arr.join(
      Arr.map(skipped, (skip) => ` ${coded ? `[${skip.code}] ` : ""}${skip.reason}`),
      "",
    )}`;
  return invalidRequest(
    "model_override_unavailable",
    withGuidance({ message: account(true), userMessage: account(false) }, `Fix the override, or omit it to use ${route}'s route.`),
  );
};

/** Static override checks share the configuration's selector grammar and cross-field policy. An agent supplies its defaults. */
const validatedModelOverride = (
  definition: Profiles.ProfileDefinition,
  route: string,
  override: Profiles.SubagentModelOverride,
  agent: CustomAgent | undefined,
  context: SubagentContextMode | undefined,
): Effect.Effect<Profiles.ProfileCandidate, InvalidSubagentRequestError> => {
  const candidate = Routing.launchCandidate(Profiles.modelOverrideCandidate(override, definition, agent), undefined, context);
  const issues = Arr.map(Profiles.profileCandidateValidationIssues(candidate), (issue) => issue.code);
  if (issues.length === 0) return Effect.succeed(candidate);
  return refuse(
    "model_override_invalid",
    withGuidance(
      `Model override ${modelOverrideLabel(override)} is invalid for ${route}\n\nViolations: ${Arr.join(issues, ", ")}.`,
      "Use a provider/model selector or parent.",
    ),
  );
};

const exhaustedRoute = (name: string, exhausted: ReadonlyArray<Profiles.SkippedProfileCandidate>): InvalidSubagentRequestError => {
  const skipCodes = Arr.join(
    Arr.map(exhausted, (candidate) => `${candidate.candidateIndex === undefined ? "route" : `candidate ${candidate.candidateIndex + 1}`}[${candidate.code}]`),
    ", ",
  );
  const reasons = Arr.reduce(exhausted, "", (text, candidate) => `${text} ${candidate.reason}`);
  const subject = `${name} has no eligible candidate after pre-start checks.`;
  return invalidRequest(
    "profile_no_eligible_model",
    // The user's copy leaves out the skip codes.
    { message: `${subject}${skipCodes ? ` Skipped: ${skipCodes}.` : ""}${reasons}`, userMessage: `${subject}${reasons}` },
  );
};

/** The first planned attempt after the start position whose model resolves and passes preflight. */
const firstReadyCandidate = Effect.fn("HostProfileResolution.firstReadyCandidate")(function* (
  plan: Routing.ProfileResolution,
  registry: ModelRegistry,
  skipped: Profiles.SkippedProfileCandidate[] = [],
  afterIndex = -1,
) {
  const later = (candidate: Profiles.SkippedProfileCandidate) => (candidate.candidateIndex ?? -1) > afterIndex;
  if (plan.kind === "failed") return { ready: undefined, skipped: [...skipped, ...Arr.filter(plan.skippedCandidates, later)] };
  for (const attempt of plan.attempts) {
    if (attempt.candidateIndex <= afterIndex) continue;
    skipped.push(...Arr.filter(attempt.skippedBefore ?? [], later));
    const outcome = yield* Effect.result(resolveConcreteModel(attempt, registry));
    if (Result.isSuccess(outcome)) return { ready: { attempt, resolved: outcome.success }, skipped };
    skipped.push({
      candidateIndex: attempt.candidateIndex,
      candidate: Profiles.skippedCandidateRoute(attempt),
      code: subagentErrorCode(outcome.failure),
      reason: outcome.failure.message,
    });
  }
  return { ready: undefined, skipped: [...skipped, ...Arr.filter(plan.trailingSkippedCandidates, later)] };
});

const validatedStartInput = Effect.fn("HostProfileResolution.validatedStartInput")(function* (rawInput: SubagentProfileStartSpec) {
  const task = Str.trim(rawInput.task);
  if (!task) return yield* invalidRequest("task_required", "agent_start requires every agent to have a task.");
  const disallowedField = firstDisallowedLaunchOverride(rawInput);
  if (disallowedField) return yield* invalidRequest("launch_override_not_allowed", disallowedLaunchOverrideMessage(disallowedField));
  return task;
});

/** The agent a start item names, from the batch's captured configuration. */
const launchedAgent = (
  rawInput: SubagentProfileStartSpec,
  profileSnapshot: SessionProfileSnapshot,
): Effect.Effect<CustomAgent | undefined, InvalidSubagentRequestError> => {
  const name = Str.trim(rawInput.agent ?? "");
  if (!name) return Effect.undefined;
  if (Str.trim(rawInput.profile ?? ""))
    return refuse(
      "agent_profile_conflict",
      withGuidance(
        `Agent ${name} can't be combined with a profile\n\nAn agent already routes through its configured profile.`,
        "Set either agent or profile on the start item, not both.",
      ),
    );
  const { effectiveConfig: config } = profileSnapshot;
  const lookup = lookupCustomAgent(config, name);
  if (lookup.kind === "found") return Effect.succeed(lookup.agent);
  const available =
    Arr.join(
      Arr.map(config.agents, (agent) => agent.name),
      ", ",
    ) || "none";
  return lookup.kind === "invalid"
    ? refuse(
        "agent_invalid",
        `Agent ${name} is invalid, so it can't start\n\nRepair its entry under agents in ${homeDisplayPath(lookup.scope === "project" ? config.projectConfigPath : config.globalConfigPath)}, then reload. /subagents doctor lists the invalid fields.`,
      )
    : refuse(
        "agent_unknown",
        withGuidance(`Unknown agent ${name}\n\nConfigured agents: ${available}.`, "Call agent_profiles to list them, or launch a profile instead."),
      );
};

export const resolveProfileStart = Effect.fn("HostProfileResolution.resolveProfileStart")(function* (
  pi: ExtensionAPI,
  rawInput: SubagentProfileStartSpec,
  ctx: ExtensionContext,
  environment: SubagentSessionEnvironment,
  capturedProfiles?: SessionProfileSnapshot,
): Effect.fn.Return<StartSubagentRequest, InvalidSubagentRequestError, SubagentProfileService | SubagentBackendRegistry> {
  const profiles = yield* SubagentProfileService;
  const profileSnapshot = capturedProfiles ?? (yield* profiles.capture);
  const agent = yield* launchedAgent(rawInput, profileSnapshot);
  const selectedProfile = agent?.profile ?? Str.trim(rawInput.profile ?? "");
  if (!selectedProfile)
    return yield* invalidRequest("profile_required", `Choose a subagent profile (${Arr.join(Profiles.PROFILE_IDS, ", ")}) or name a configured custom agent.`);
  if (!Profiles.isProfileId(selectedProfile))
    return yield* invalidRequest(
      "profile_unknown",
      `Unknown subagent profile "${selectedProfile}". Available profiles: ${Arr.join(Profiles.PROFILE_IDS, ", ")}.`,
    );
  const definition = PROFILE_DEFINITIONS[selectedProfile];
  const route = agent ? `agent ${agent.name}` : `profile ${definition.id}`;
  const subject = agent ? `Agent ${agent.name} (profile ${definition.id})` : `Profile ${definition.id}`;
  const parent = environment.parentContext ?? (yield* captureHostParentContext(pi, ctx));
  // Candidate probes can outlast the session, so later registry reads use this capture.
  const registry = yield* readHost(() => ctx.modelRegistry);
  const config = profileSnapshot.effectiveConfig;
  const { candidates } = config.profiles[definition.id];
  const override = rawInput.model;
  const candidate = override ? yield* validatedModelOverride(definition, route, override, agent, rawInput.context) : undefined;
  const available = profileEnvironment(registry, parent);
  const plan = candidate
    ? Routing.resolveProfileOverridePlan(definition.id, candidate, available)
    : Routing.resolveProfilePlan(definition.id, config, available, agent, rawInput.context);
  if (plan.kind === "failed") {
    if (Arr.some(Routing.FORK_FAILURE_CODES, (code) => code === plan.code)) return yield* forkFailure(plan.code, plan.message);
    return yield* override ? modelOverrideUnavailable(route, override, plan.skippedCandidates) : invalidRequest(plan.code, plan.message);
  }
  // An override matching a route candidate keeps the remaining route for its next-candidate hint.
  const routeIndex = override ? overrideRouteIndex(candidates, override) : undefined;
  const task = yield* validatedStartInput(rawInput);
  const { ready, skipped } = yield* firstReadyCandidate(plan, registry);
  if (!ready) return yield* override ? modelOverrideUnavailable(route, override, skipped) : exhaustedRoute(subject, skipped);
  // An item's isolation wins over the agent's. The launch retains this initial choice on fallback.
  const requested = rawInput.isolation ?? agent?.isolation;
  const writer = ready.attempt.writeIntent === "writer";
  const isolationWarning =
    !writer && requested !== undefined ? yield* readOnlyIsolation(subject, rawInput.isolation === undefined && agent !== undefined, requested) : undefined;
  const launch = Effect.fn("HostProfileResolution.plannedCandidate")(function* (
    { attempt, resolved }: NonNullable<typeof ready>,
    skippedCandidates: readonly Profiles.SkippedProfileCandidate[],
  ): Effect.fn.Return<StartCandidate, InvalidSubagentRequestError> {
    if (attempt.effectiveContext === "fork" && (!parent.sessionFile || !parent.leafId))
      return yield* forkFailure(
        "fork_context_unavailable",
        `${subject} can't fork this conversation\n\nForking needs a saved session with at least one message.`,
      );
    const routeContinuation = freezeSnapshot({
      candidates: candidate && routeIndex === undefined ? [candidate] : candidates,
      selectedCandidateIndex: routeIndex ?? attempt.candidateIndex,
    });
    const tools = piChildToolSnapshot(yield* piRootActiveToolSnapshot(yield* readHost(() => pi.getActiveTools())), agent?.tools, attempt.writeIntent);
    const withheldToolsWarning =
      tools.withheld.length > 0
        ? `Withheld the agent's ${Arr.join(tools.withheld, ", ")}: ${subject} resolved read-only, so it doesn't get Pi's edit and write tools.`
        : undefined;
    const warning = Arr.join(Arr.filter([isolationWarning, withheldToolsWarning], Predicate.isNotUndefined), " ");

    const { source, routeSource, candidateIndex, reason } = attempt;
    return {
      openaiFastMode: attempt.openaiFastMode,
      selection: { source, routeSource, candidateIndex, reason, skippedCandidates, ...(warning && { warning }) },
      routeContinuation,
      context: attempt.effectiveContext,
      writeIntent: attempt.writeIntent,
      ...resolved,
      effort: attempt.effort,
      effortWasExplicit: attempt.effortWasExplicit,
      activeTools: tools.tools,
    };
  });
  const selected = yield* launch(ready, skipped);
  const backends = yield* Effect.context<SubagentBackendRegistry>();
  // Reuse the frozen route and environment, but preserve the first ready candidate's automatic context choice.
  const fallbackPlan =
    !override && ready.attempt.contextChoice === "auto" && ready.attempt.candidateIndex + 1 < candidates.length
      ? Routing.resolveProfilePlan(definition.id, config, available, agent, rawInput.context, selected.context)
      : plan;
  const routeFallback: RouteFallback = ({ selection, failed }) =>
    firstReadyCandidate(fallbackPlan, registry, [...selection.skippedCandidates, failed], failed.candidateIndex ?? Number.POSITIVE_INFINITY).pipe(
      Effect.provideContext(backends),
      Effect.flatMap(({ ready: following, skipped: skippedCandidates }) =>
        following ? Effect.map(launch(following, skippedCandidates), (next) => ({ skippedCandidates, next })) : Effect.succeed({ skippedCandidates }),
      ),
    );
  // Every copy of the name, including a worktree's recorded launch, keeps the display bound.
  const name = sanitizeName(rawInput.name ?? "");
  return {
    ...(name && { name }),
    ...(writer && requested && { writerWorkspaceModeOverride: requested }),
    task,
    profile: definition.id,
    ...(agent && { agent: agent.name }),
    // An agent's instructions replace its routed profile's guidance.
    profileGuidance: agent?.instructions ?? definition.guidance,
    ...(override ? { modelOverride: override } : { routeFallback }),
    cwd: environment.cwd,
    projectTrusted: environment.projectTrusted,
    parentModel: parent.model,
    parentSessionId: parent.sessionId,
    ...(parent.sessionFile && { parentSessionFile: parent.sessionFile }),
    ...(parent.leafId && { parentLeafId: parent.leafId }),
    ...selected,
    nestingPolicy: config.nesting,
  };
});
