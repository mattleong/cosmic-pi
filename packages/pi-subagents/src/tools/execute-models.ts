import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { hostProfileEnvironment } from "../boundary/host-profile-resolution.ts";
import type { InvalidSubagentRequestError } from "../run/errors.ts";
import type { SubagentParentContext } from "../run/model.ts";
import { customAgentCandidate } from "../profiles/agents.ts";
import { profileCandidateLabel, PROFILE_IDS, type ProfileCandidate, type ProfileId } from "../profiles/model.ts";
import { PROFILE_DEFINITIONS } from "../profiles/definitions.ts";
import { resolveProfilePlan, type ProfileResolution } from "../profiles/resolve.ts";
import { SubagentProfileService } from "../profiles/service.ts";
import { toolResult } from "./execute-result.ts";
import { modelsContract } from "./discovery-contract.ts";
import { profileDefaults } from "./details-projection.ts";
import { modelDetails } from "./details.ts";
import type { ProfileCandidateDiscovery, SubagentAgentView, SubagentInvalidAgentView, SubagentProfileView } from "./model.ts";
import type { SubagentModelsInput } from "./schema.ts";
import { joinFacts } from "./text-fragments.ts";
import { findOrUndefined } from "pi-cosmic-core/array";

const candidateLines = (candidates: ReadonlyArray<ProfileCandidateDiscovery>) =>
  candidates.length > 0
    ? Arr.map(candidates, (candidate, index) => `  ${index + 1}. ${profileCandidateLabel(candidate)} · ${candidate.status}\n     ${candidate.reason}`)
    : ["  disabled · no candidates"];

const agentOverrides = (agent: SubagentAgentView) =>
  joinFacts(
    `profile=${agent.profile}`,
    `source=${agent.source}`,
    agent.effort && `effort=${agent.effort}`,
    agent.context && `context=${agent.context}`,
    agent.writeIntent && `intent=${agent.writeIntent}`,
    agent.isolation && `isolation=${agent.isolation}`,
    agent.tools?.allow && `tools allow=${Arr.join(agent.tools.allow, ",") || "none"}`,
    agent.tools?.deny && `tools deny=${Arr.join(agent.tools.deny, ",") || "none"}`,
  );

const formatAgentDiscovery = (agents: ReadonlyArray<SubagentAgentView>, invalidAgents: ReadonlyArray<SubagentInvalidAgentView>): ReadonlyArray<string> =>
  agents.length === 0 && invalidAgents.length === 0
    ? []
    : [
        "Custom agents · set agent instead of profile; each agent's overrides apply to its profile's candidates",
        "",
        ...Arr.flatMap(agents, (agent) => [`${agent.name} — ${agent.description}`, `  ${agentOverrides(agent)}`, ...candidateLines(agent.candidates), ""]),
        ...Arr.map(invalidAgents, (entry) => `${entry.name ?? "all agents"} · invalid ${entry.scope} configuration · can't start until repaired`),
      ];

const formatProfileDiscovery = (
  profiles: ReadonlyArray<SubagentProfileView>,
  agents: ReadonlyArray<SubagentAgentView>,
  invalidAgents: ReadonlyArray<SubagentInvalidAgentView>,
): string =>
  Arr.join(
    [
      "Profile routes · static preflight",
      "Choose a profile or a named custom agent for each launch.",
      "Each candidate lists model, effort, context, write intent, and fast mode.",
      "Static eligibility only · executable and authentication checks run at launch.",
      "",
      ...Arr.flatMap(profiles, (profile) => [
        `${profile.id} — ${profile.description}`,
        `  source=${profile.source} · defaults: context=${profile.defaultContext} · intent=${profile.defaultWriteIntent} · effort=${profile.defaultEffort}`,
        ...candidateLines(profile.candidates),
        "",
      ]),
      ...formatAgentDiscovery(agents, invalidAgents),
    ],
    "\n",
  );

/** Projects each declared candidate with its static planning outcome. */
const candidateDiscovery = (candidates: ReadonlyArray<ProfileCandidate>, resolution: ProfileResolution): ReadonlyArray<ProfileCandidateDiscovery> => {
  const attempts = resolution.kind === "resolved" ? resolution.attempts : [];
  return Arr.map(candidates, (candidate, index) => {
    const attempt = findOrUndefined(attempts, (value) => value.candidateIndex === index);
    const omitted = findOrUndefined(resolution.skippedCandidates, (value) => value.candidateIndex === index);
    return Object.assign({}, candidate, {
      status: attempt ? ("eligible" as const) : ("skipped" as const),
      reason: attempt
        ? "Candidate is statically eligible before model authentication and readiness checks."
        : (omitted?.reason ?? "Candidate was not eligible."),
    });
  });
};

export const executeModelsAction = Effect.fn("SubagentTools.models")(function* (
  input: SubagentModelsInput,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  parentContext?: SubagentParentContext,
): Effect.fn.Return<AgentToolResult<unknown>, InvalidSubagentRequestError, SubagentProfileService> {
  const { effectiveConfig: config } = yield* (yield* SubagentProfileService).capture;
  const ids: ReadonlyArray<ProfileId> = input.profile ? [input.profile] : PROFILE_IDS;
  const environment = yield* hostProfileEnvironment(pi, ctx, parentContext);
  const profiles = Arr.map(ids, (id): SubagentProfileView => {
    const definition = PROFILE_DEFINITIONS[id];
    return {
      id,
      description: definition.description,
      source: config.profileSources[id],
      ...profileDefaults(definition),
      candidates: candidateDiscovery(config.profiles[id].candidates, resolveProfilePlan(id, config, environment)),
    };
  });
  const agents = Arr.map(
    Arr.filter(config.agents, (agent) => ids.includes(agent.profile)),
    (agent): SubagentAgentView => {
      // The agent's private instructions stay out of discovery; its candidates show its overrides.
      const candidates = Arr.map(config.profiles[agent.profile].candidates, (candidate) => customAgentCandidate(candidate, agent));
      const resolution = resolveProfilePlan(agent.profile, config, environment, agent);
      const { instructions: _instructions, ...publicAgent } = agent;
      return { ...publicAgent, candidates: candidateDiscovery(candidates, resolution) };
    },
  );
  const { invalidAgents } = config;
  return toolResult(
    formatProfileDiscovery(profiles, agents, invalidAgents),
    modelDetails({ profiles, agents, invalidAgents, parentModel: environment.parentModel }),
    modelsContract(profiles, agents, invalidAgents),
  );
});
