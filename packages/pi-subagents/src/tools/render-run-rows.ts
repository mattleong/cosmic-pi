import { synchronousNow } from "pi-cosmic-core/platform/native-clock";
import { formatSessionActivity, formatSessionAge } from "../ui/run-presentation.ts";
import { joinFacts } from "./text-fragments.ts";
import { aggregateUsage } from "../ui/metrics.ts";
import { runRouteFact, writerFact } from "../ui/run-facts.ts";
import type { SubagentRunView } from "../run/model.ts";
import type { SubagentRunCard } from "./details-schema.ts";

/** A read and a wait share these facts but use different clocks, parent labels and saved report evidence. */
export const runDetailFacts = (run: SubagentRunView | SubagentRunCard, generation: number, parent?: string | false) => [
  run.id,
  runRouteFact(run),
  writerFact(run),
  parent,
  run.context === "fork" && "forked context",
  generation > 1 && `assignment ${generation}`,
  aggregateUsage([run]),
];

export const runTiming = (run: {
  readonly endedAt?: number | undefined;
  readonly lastActivityAt?: number | undefined;
  readonly startedAt?: number | undefined;
}): string => {
  const now = synchronousNow();
  const elapsed = formatSessionAge(run.endedAt ?? now, run.startedAt);
  const activeAge = run.endedAt === undefined ? formatSessionActivity(now, run.lastActivityAt) : "";
  return joinFacts(elapsed, activeAge && `active ${activeAge}`);
};
