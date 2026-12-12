import * as Schema from "effect/Schema";
import { MAX_CUSTOM_AGENT_TOOL_NAME_CHARS, MAX_CUSTOM_AGENT_TOOL_NAMES, MAX_RESOLVED_CUSTOM_AGENTS } from "../profiles/agents.ts";
import { MAX_PROFILE_CANDIDATES, PROFILE_IDS } from "../profiles/model.ts";
import * as Details from "./details-schema.ts";

export const MAX_DISCOVERY_TEXT_CHARS = Details.MAX_PROFILE_CANDIDATE_REASON_CHARS;
const candidates = Details.boundedArray(Details.DiscoveryCandidateSchema, MAX_PROFILE_CANDIDATES);
const toolNames = Details.boundedArray(Details.NonEmptyText(MAX_CUSTOM_AGENT_TOOL_NAME_CHARS), MAX_CUSTOM_AGENT_TOOL_NAMES);

export const ModelsContractFields = {
  profiles: Details.boundedArray(Schema.Struct({ ...Details.profileFields(MAX_DISCOVERY_TEXT_CHARS), candidates }), PROFILE_IDS.length),
  /** Custom agents, each with its routed profile's candidates after the agent's overrides. */
  agents: Schema.optionalKey(
    Details.boundedArray(
      Schema.Struct({
        ...Details.AgentRouteFields,
        tools: Schema.optionalKey(Schema.Struct({ allow: Schema.optionalKey(toolNames), deny: Schema.optionalKey(toolNames) })),
        candidates,
      }),
      MAX_RESOLVED_CUSTOM_AGENTS,
    ),
  ),
  /** Agents that fail closed; an entry without a name stands for a whole invalid `agents` object. */
  invalidAgents: Schema.optionalKey(Details.boundedArray(Details.InvalidAgentCardSchema, Details.MAX_INVALID_AGENT_ENTRIES)),
};
