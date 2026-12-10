import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import {
  decodeSubagentContract,
  type AgentListContractEntry,
  type AgentReadContract,
  type AgentReadContractEntry,
} from "../../src/tools/contract-schema.ts";

type AgentReadView<View, Entry> = Omit<AgentReadContract, "view" | "agents"> & {
  readonly view: View;
  readonly agents: ReadonlyArray<Entry>;
};

const listView = (
  decoded: AgentReadContract | undefined,
): AgentReadView<"list", AgentListContractEntry> | undefined =>
  decoded?.view === "list"
    ? {
        ...decoded,
        view: "list",
        agents: Arr.filter(
          decoded.agents,
          (agent): agent is AgentListContractEntry => "self" in agent,
        ),
      }
    : undefined;

const readView = (
  decoded: AgentReadContract | undefined,
): AgentReadView<"read", AgentReadContractEntry> | undefined =>
  decoded?.view === "read"
    ? {
        ...decoded,
        view: "read",
        agents: Arr.filter(
          decoded.agents,
          (agent): agent is AgentReadContractEntry => "textStatus" in agent,
        ),
      }
    : undefined;

/** An `agent_read` listing's structured result, or undefined for anything else. */
export const decodeAgentListContract = Fn.flow(decodeSubagentContract("agent_read"), listView);

/** An `agent_read` of named agents' structured result, or undefined for anything else. */
export const decodeAgentReadContract = Fn.flow(decodeSubagentContract("agent_read"), readView);
