import type { RunRecord } from "./internal.ts";
import { emptyUsage, isTerminalRunState, type SubagentUsage } from "./model.ts";
import { addUsage } from "./state.ts";

/** Usage one run spent with one model that the session record does not hold yet. */
export interface SessionUsageCharge {
  /** The run's `provider/model` selector when the child reported the usage. */
  readonly model: string;
  /** The run's custom agent, or else its profile. */
  readonly note?: string | undefined;
  readonly usage: SubagentUsage;
}

/**
 * The session's known subagent usage: what earlier runtimes of this session recorded, runs this
 * runtime already evicted, and current runs. It also holds each current run's usage the session
 * record does not hold yet, by model. The service owns the only instance, under the run lock.
 */
export interface SessionUsageLedger {
  readonly restored: SubagentUsage;
  retired: SubagentUsage;
  readonly unrecorded: WeakMap<RunRecord, Map<string, SubagentUsage>>;
}

export const emptySessionUsageLedger = (
  restored: SubagentUsage = emptyUsage(),
): SessionUsageLedger => ({ restored, retired: emptyUsage(), unrecorded: new WeakMap() });

const withoutContext = (usage: SubagentUsage): SubagentUsage => {
  const { contextPercent: _context, ...counted } = usage;
  return counted;
};

/**
 * Holds usage the run just merged for the session record, charged to the model the run was using
 * then: a child's reply updates the run's model before the usage it reports after that reply.
 */
export const accrueRunUsageLocked = (
  ledger: SessionUsageLedger,
  record: RunRecord,
  usage: SubagentUsage,
): void => {
  const byModel = ledger.unrecorded.get(record) ?? new Map<string, SubagentUsage>();
  const { model } = record.view;
  byModel.set(model, addUsage(byModel.get(model) ?? emptyUsage(), withoutContext(usage)));
  ledger.unrecorded.set(record, byModel);
};

export const retireRunUsageLocked = (ledger: SessionUsageLedger, record: RunRecord): void => {
  ledger.retired = addUsage(ledger.retired, withoutContext(record.view.usage));
};

export const sessionUsageLocked = (
  ledger: SessionUsageLedger,
  records: ReadonlyMap<string, RunRecord>,
): SubagentUsage => {
  let total = addUsage(ledger.restored, ledger.retired);
  for (const record of records.values()) total = addUsage(total, withoutContext(record.view.usage));
  return total;
};

const isEmptyUsage = (usage: SubagentUsage): boolean =>
  usage.input === 0 &&
  usage.output === 0 &&
  usage.cacheRead === 0 &&
  usage.cacheWrite === 0 &&
  usage.totalTokens === 0 &&
  (usage.cost ?? 0) === 0;

/**
 * Takes each run's usage the session record does not hold yet, one charge per model. Unless
 * `includeActive`, only runs whose assignment has settled are taken, so the record grows once per
 * assignment instead of once per child turn.
 */
export const takeUnrecordedUsageLocked = (
  ledger: SessionUsageLedger,
  records: Iterable<RunRecord>,
  includeActive = false,
): ReadonlyArray<SessionUsageCharge> => {
  const taken: SessionUsageCharge[] = [];
  for (const record of records) {
    const { state, agent, profile } = record.view;
    if (!includeActive && !isTerminalRunState(state) && state !== "paused") continue;
    const byModel = ledger.unrecorded.get(record);
    if (!byModel) continue;
    ledger.unrecorded.delete(record);
    const note = agent ?? profile;
    for (const [model, usage] of byModel)
      if (!isEmptyUsage(usage)) taken.push({ model, usage, ...(note && { note }) });
  }
  return taken;
};
