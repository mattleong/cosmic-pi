import * as Arr from "effect/Array";
import * as Attention from "./attention.ts";
import { isFinished, type ActivityRow } from "./model.ts";

export type GroupSummary = Readonly<ReturnType<typeof rowSummary>>;
export const emptyGroupSummary: GroupSummary = {
  items: 0,
  running: 0,
  pending: 0,
  queued: 0,
  stopping: 0,
  paused: 0,
  terminal: 0,
  stopped: 0,
  awaited: 0,
  attention: Attention.emptyAttention,
};

export const addGroupSummaries = (left: GroupSummary, right: GroupSummary): GroupSummary => ({
  items: left.items + right.items,
  running: left.running + right.running,
  pending: left.pending + right.pending,
  queued: left.queued + right.queued,
  stopping: left.stopping + right.stopping,
  paused: left.paused + right.paused,
  terminal: left.terminal + right.terminal,
  stopped: left.stopped + right.stopped,
  awaited: left.awaited + right.awaited,
  attention: Attention.addAttention(left.attention, right.attention),
});

export const rowSummary = (row: ActivityRow) => ({
  items: 1,
  running: Number(row.status === "running"),
  pending: Number(row.status === "pending"),
  queued: Number(Attention.activityAwaitingTurn(row)),
  stopping: Number(row.status === "stopping"),
  paused: Number(row.status === "paused"),
  terminal: Number(isFinished(row)),
  stopped: Number(row.status === "cancelled"),
  awaited: Number(row.awaited === true),
  attention: Attention.activityAttentionCounts(row),
});

export const summarizeGroup = (rows: readonly ActivityRow[]): GroupSummary =>
  Arr.reduce(rows, emptyGroupSummary, (total, row) => addGroupSummaries(total, rowSummary(row)));

const count = (n: number, label: string): string[] => (n ? [`${n} ${label}`] : []);

export const activeWorkLabels = ({ running, pending, queued, stopping, paused }: GroupSummary): string[] => [
  ...count(running, "running"),
  ...count(Math.max(0, pending - queued), "starting"),
  ...count(queued, "queued"),
  ...count(stopping, "stopping"),
  ...count(paused, "paused"),
];

export const endedWorkLabels = (summary: Pick<GroupSummary, "stopped">): string[] => count(summary.stopped, "stopped");

/**
 * Section rows use the same attention words as the title and the Needs-your-input banner. As room runs out, ended work and awaits go first, then live work,
 * then parent waits.
 */
export const groupSummaryLabels = (summary: GroupSummary, detail: "full" | "live" | "attention" | "urgent" = "full"): string[] => [
  // Last of all, parent waits give way: the agent's own row still says it is waiting for reply.
  ...Attention.activityAttentionLabels(detail === "urgent" ? { ...summary.attention, parent: 0 } : summary.attention),
  ...(detail === "attention" || detail === "urgent" ? [] : activeWorkLabels(summary)),
  ...(detail === "full" ? endedWorkLabels(summary) : []),
  ...(detail === "full" ? count(summary.awaited, "awaited") : []),
];

export const workStateLabels = (summary: GroupSummary): string[] => [
  ...activeWorkLabels(summary),
  ...Attention.activityAttentionLabels(summary.attention),
  ...count(Math.max(0, summary.terminal - summary.stopped - summary.attention.failed), "finished"),
  ...endedWorkLabels(summary),
];
