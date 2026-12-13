import * as Effect from "effect/Effect";
import type { CanonicalWriterCwd, WriterLeaseContract } from "../boundary/writer-lease.ts";
import { DEFAULT_MAX_ACTIVE_RUNS, type SubagentNestingPolicy } from "../config/schema.ts";
import {
  failureFields,
  type GuidedText,
  invalidRequest,
  SubagentCapacityError,
  SubagentWriterConflictError,
  withGuidance,
  withGuidanceClause,
} from "./errors.ts";
import { isCleanupOwed, type RunAccess, type RunRecord } from "./internal.ts";
import { SUBAGENT_ROOT_RUN_ID } from "./model.ts";
import type { WriterPoolLookup, WriterPools } from "./writer-pool.ts";
import type { RunNotificationDelivery } from "../completions/delivery.ts";
import type { RunProcessInitializer } from "./process-lifecycle.ts";

/** Capabilities shared by a new launch and a resuming assignment. */
export interface RunStartup extends Omit<RunAccess, "requireRecord"> {
  readonly sendPeerNotices: Effect.Effect<void>;
  readonly allocateAssignmentAttemptToken: () => string;
  readonly writerLeases: WriterLeaseContract;
  readonly writerPools: WriterPoolLookup & Pick<WriterPools, "joinLocked">;
  readonly delivery: RunNotificationDelivery;
  readonly initializeProcess: RunProcessInitializer;
}

export const canonicalizeWriterCwd = (writerLeases: WriterLeaseContract, cwd: string) =>
  writerLeases.canonicalize(cwd).pipe(Effect.mapError((error) => invalidRequest("writer_cwd_canonicalization_failed", error.message)));

/** A launch or respawn must still point to the directory and lease identity it reserved. */
export const matchesWriterCwd = (current: CanonicalWriterCwd | undefined, expected: CanonicalWriterCwd | undefined) =>
  expected !== undefined && current?.filesystemIdentity === expected.filesystemIdentity && current.digest === expected.digest;

const ownsProcessSlot = (record: RunRecord): boolean =>
  isCleanupOwed(record) || record.process !== undefined || record.view.state === "starting" || record.evictionClaim !== undefined;

export type SlotUse = Readonly<{ used: number; limit: number }>;

export type CapacityUse = Readonly<{ direct: SlotUse; tree: SlotUse }>;

/** The slots `parentRunId`'s direct children and the whole tree hold now, as admission counts them. */
export const capacityUse = (
  records: ReadonlyMap<string, RunRecord>,
  parentRunId: string,
  nesting: SubagentNestingPolicy,
  excluded?: RunRecord,
): CapacityUse => {
  let direct = 0;
  let tree = 0;
  for (const record of records.values()) {
    if (record === excluded || !ownsProcessSlot(record)) continue;
    tree++;
    const parent = record.evictionClaim ? record.evictionClaim.parentRunId : (record.view.parentRunId ?? SUBAGENT_ROOT_RUN_ID);
    if (parent === parentRunId) direct++;
  }
  return { direct: { used: direct, limit: nesting.maxDirectChildren }, tree: { used: tree, limit: nesting.maxActiveRuns ?? DEFAULT_MAX_ACTIVE_RUNS } };
};

/** Check the direct-child limit before the tree's, including launch slots no record owns yet. */
export const capacityError = (
  records: ReadonlyMap<string, RunRecord>,
  parentRunId: string,
  nesting: SubagentNestingPolicy,
  excluded?: RunRecord,
  held: { readonly direct: number; readonly tree: number } = { direct: 0, tree: 0 },
): SubagentCapacityError | undefined => {
  const { direct, tree } = capacityUse(records, parentRunId, nesting, excluded);
  // Require positive capacity evidence: even a malformed numeric limit must fail closed.
  if (!(direct.used + held.direct < direct.limit))
    return SubagentCapacityError.make({
      limit: direct.limit,
      code: "direct_child_capacity",
      ...failureFields(
        withGuidance(`Direct-child capacity reached for ${parentRunId} (${direct.limit}).`, "Stop an active run among this parent's direct children first."),
      ),
    });
  if (!(tree.used + held.tree < tree.limit))
    return SubagentCapacityError.make({
      limit: tree.limit,
      code: "tree_capacity",
      ...failureFields(
        withGuidance(`Active subagent limit reached (${tree.limit}).`, "Wait for a run to finish or stop one first; nesting.maxActiveRuns sets the limit."),
      ),
    });
  return undefined;
};

const conflict = (active: RunRecord | undefined, message: string | GuidedText, transient = false) =>
  SubagentWriterConflictError.make({
    activeId: active?.view.id ?? "shared-writer-pool",
    activeName: active?.launch.name ?? "shared writer pool",
    ...failureFields(message),
    transient,
  });

const retry = (active: RunRecord | undefined, message: string) => conflict(active, withGuidanceClause(message, "retry shortly."), true);

export const writerConflictError = (
  records: ReadonlyMap<string, RunRecord>,
  pools: WriterPoolLookup,
  canonicalCwd: CanonicalWriterCwd,
  excluded?: RunRecord,
): SubagentWriterConflictError | undefined => {
  const pool = pools.get(canonicalCwd.digest);

  const activeId = pool?.members.keys().next().value;
  const active = activeId ? records.get(activeId) : undefined;
  switch (pool?.state) {
    case undefined:
    case "pending":
    case "preparing":
    case "held":
      break;
    case "quarantined":
      return conflict(active, "Shared-cwd writer ownership remains quarantined because cleanup could not be confirmed.");
    case "failed":
      return retry(active, "Shared-cwd writer-pool preparation failed and existing members are still cleaning up");
    case "releasing":
      return retry(active, "Shared-cwd writer ownership is still being released");
  }
  // Any number of in-process writers share a pool; only a member whose cleanup is still
  // unconfirmed keeps new writers out of its cwd.
  for (const record of records.values()) {
    if (record === excluded || record.canonicalWriterCwd?.digest !== canonicalCwd.digest || !isCleanupOwed(record) || record.view.writeIntent !== "writer")
      continue;
    const writer = `Writer ${record.launch.name} (${record.view.id})`;
    return record.cleanupState.disposition === "quarantined"
      ? conflict(record, `${writer} remains quarantined because cleanup could not be confirmed.`)
      : retry(record, `${writer} is still cleaning up`);
  }
  return undefined;
};
