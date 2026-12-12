import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { SubagentRunView } from "../run/model.ts";
import { encodeSubagentContract, type SubagentContract } from "./contract-schema.ts";
import { compactToolDetails } from "./details.ts";
import type { OutcomeDetails, AgentToolDetails } from "./details-schema.ts";
import { boundToolOutput, formatActionFailures } from "./format.ts";
import type { SubagentActionFailure } from "./model.ts";
import { lifecycleContract, type LifecycleContractOutcome } from "./contract.ts";
import { formatRunBlocks, runViewBlock } from "./run-block.ts";
import type { SubagentLifecycleInput } from "./schema.ts";
import * as Str from "effect/String";

const ACKNOWLEDGEMENT_HEADINGS = { interrupt: "Interrupted; these runs are paused.", stop: "Stop requested." } as const satisfies Record<
  SubagentLifecycleInput["action"],
  string
>;

export const toolResult = (text: string, details: OutcomeDetails | AgentToolDetails | undefined, contract: SubagentContract): AgentToolResult<unknown> => ({
  // Each part bounds every run's share, so the guard never cuts a delivered outcome.
  content: [{ type: "text", text: boundToolOutput(text) }],
  details,
  structuredContent: encodeSubagentContract(contract),
});

/** One block per lifecycle target, without its report, which only an await or notice delivers. */
export const presentLifecycleResult = (action: SubagentLifecycleInput["action"], outcomes: readonly LifecycleContractOutcome[], now: number) => {
  const runs: SubagentRunView[] = [];
  const actionFailures: SubagentActionFailure[] = [];
  for (const outcome of outcomes) {
    if ("run" in outcome) runs.push(outcome.run);
    else actionFailures.push(outcome.failure);
  }
  const contract = lifecycleContract(action, outcomes);
  const blocks = Arr.map(runs, (run) => runViewBlock(run, undefined, now));
  const acknowledgement = blocks.length ? formatRunBlocks([ACKNOWLEDGEMENT_HEADINGS[action]], blocks) : "";
  return toolResult(
    Fn.pipe([acknowledgement, formatActionFailures(actionFailures)], Arr.filter(Str.isNonEmpty), Arr.join("\n\n")),
    compactToolDetails({ action, runs, actionFailures }),
    contract,
  );
};
