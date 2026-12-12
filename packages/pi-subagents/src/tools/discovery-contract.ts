import * as Arr from "effect/Array";
import { MAX_CUSTOM_AGENT_DESCRIPTION_CHARS } from "../profiles/agents.ts";
import { MAX_PROFILE_MODEL_SELECTOR_CHARS } from "../profiles/model.ts";
import { SUBAGENT_TOOL_NAME } from "../run/tool-policy.ts";
import type { SubagentModelsContract } from "./contract-schema.ts";
import { agentOverrides, candidateFacts, optionalFields, profileDefaults } from "./details-projection.ts";
import { metadata } from "./contract.ts";
import { MAX_DISCOVERY_TEXT_CHARS } from "./discovery-contract-schema.ts";
import type { ProfileCandidateDiscovery, SubagentAgentView, SubagentInvalidAgentView, SubagentProfileView } from "./model.ts";

const contractCandidates = (candidates: ReadonlyArray<ProfileCandidateDiscovery>) =>
  Arr.map(candidates, (candidate) =>
    candidateFacts(
      candidate,
      metadata(candidate.model, MAX_PROFILE_MODEL_SELECTOR_CHARS) ?? "[redacted]",
      metadata(candidate.reason, MAX_DISCOVERY_TEXT_CHARS) ?? "No eligibility reason.",
    ),
  );

export const modelsContract = (
  profiles: ReadonlyArray<SubagentProfileView>,
  agents: ReadonlyArray<SubagentAgentView> = [],
  invalidAgents: ReadonlyArray<SubagentInvalidAgentView> = [],
): SubagentModelsContract => ({
  tool: SUBAGENT_TOOL_NAME.models,
  profiles: Arr.map(profiles, (profile) => ({
    id: profile.id,
    description: metadata(profile.description, MAX_DISCOVERY_TEXT_CHARS) ?? profile.id,
    source: profile.source,
    ...profileDefaults(profile),
    candidates: contractCandidates(profile.candidates),
  })),
  ...(agents.length > 0 && {
    agents: Arr.map(agents, (agent) => ({
      name: agent.name,
      description: metadata(agent.description, MAX_CUSTOM_AGENT_DESCRIPTION_CHARS) ?? "Custom agent.",
      ...agentOverrides(agent),
      ...(agent.tools !== undefined && {
        tools: {
          ...(agent.tools.allow !== undefined && { allow: [...agent.tools.allow] }),
          ...(agent.tools.deny !== undefined && { deny: [...agent.tools.deny] }),
        },
      }),
      candidates: contractCandidates(agent.candidates),
    })),
  }),
  ...(invalidAgents.length > 0 && { invalidAgents: Arr.map(invalidAgents, ({ scope, name }) => ({ scope, ...optionalFields({ name }) })) }),
});
