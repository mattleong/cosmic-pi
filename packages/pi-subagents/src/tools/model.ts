import type { OpenAIFastMode } from "pi-better-openai/fast-models";
import type { ProfileCandidate, SubagentModelOverride } from "../profiles/model.ts";
import type { SubagentEffort } from "../domain/routing.ts";
import type {
  SubagentProfileRouteCard,
  SubagentProfileCandidateCard,
  CompactToolActionFailure,
} from "./details-schema.ts";
import type { CustomAgent, InvalidCustomAgent } from "../profiles/agents.ts";
import type { FailedStartRecovery, SubagentRunView } from "../run/model.ts";

export interface SubagentStartFailure {
  readonly index: number;
  readonly name?: string;
  readonly message: string;
  /** `message` without the agent procedure it carries; absent when they match. */
  readonly userMessage?: string;
  readonly code?: string;
  readonly admittedRun?: FailedStartRecovery;
}

export interface SubagentStartResolvedRoute {
  readonly profile: string;
  readonly agent?: string | undefined;
  readonly model: string;
  readonly effort: SubagentEffort;
  readonly openaiFastMode: OpenAIFastMode;
  readonly candidateIndex?: number | undefined;
  readonly warning?: string | undefined;
  readonly modelOverride?: SubagentModelOverride | undefined;
}

export type SubagentStartOutcome =
  | {
      readonly index: number;
      readonly run: SubagentRunView;
    }
  | {
      readonly index: number;
      readonly failure: SubagentStartFailure;
      readonly resolvedRoute?: SubagentStartResolvedRoute | undefined;
    };

export interface SubagentActionFailure extends CompactToolActionFailure {
  /** `message` without the agent procedure it carries; absent when they match. */
  readonly userMessage?: string;
}

export interface ProfileCandidateDiscovery
  extends ProfileCandidate, Pick<SubagentProfileCandidateCard, "status" | "reason"> {}

export interface SubagentProfileView extends Omit<SubagentProfileRouteCard, "candidates"> {
  readonly candidates: ReadonlyArray<ProfileCandidateDiscovery>;
}

/** A custom agent's declaration and its routed profile's candidates after its overrides. */
export interface SubagentAgentView extends Omit<CustomAgent, "instructions"> {
  readonly candidates: ReadonlyArray<ProfileCandidateDiscovery>;
}

export type SubagentInvalidAgentView = InvalidCustomAgent;
