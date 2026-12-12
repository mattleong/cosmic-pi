import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import { activityAttention, needsYou } from "./attention.ts";
import type { ActivityRow } from "./model.ts";
import { groupedActivityTree, type GroupedActivityRow } from "./grouped-tree.ts";

export interface WidgetOptions {
  readonly collapsed?: ReadonlySet<string>;
  readonly starting?: number;
  readonly now?: number;
  readonly theme?: Pick<Theme, "fg">;
  /** A questionnaire or other input dock is on screen, so its own waiting rows need no echo. */
  readonly inputDockVisible?: boolean;
  /** Failures the user has already looked at in Activity, by `activityInspectionKey`. */
  readonly inspected?: ReadonlySet<string>;
}
export interface WidgetAllocation {
  /** Rows set aside before entries are allocated, such as a Needs-you or failure line. */
  readonly reserved?: number;
}
export interface ActivityWidgetSection {
  readonly heading: GroupedActivityRow;
  readonly entries: readonly GroupedActivityRow[];
  readonly omittedRows: number;
}

const isFailedEntry = (entry: GroupedActivityRow): boolean => entry.type === "member" && entry.row.status === "failed";

const checklist = Fn.memoize((rows: readonly ActivityRow[]): readonly GroupedActivityRow[] => groupedActivityTree(rows, { hideHistory: true }));

/** A question open on screen offers no way back to it, unlike a hidden one that offers Resume. */
const onScreenQuestion = (row: ActivityRow): boolean =>
  row.kind === "question" && activityAttention(row) === "user" && !Arr.some(row.actions ?? [], (action) => action.id === "resume");

const offScreenRows = Fn.memoize((rows: readonly ActivityRow[]): readonly ActivityRow[] => Arr.filter(rows, (row) => !onScreenQuestion(row)));
/** The rows the widget shows; those an input dock already presents are left to it. */
export const widgetRows = (rows: readonly ActivityRow[], inputDockVisible: boolean | undefined): readonly ActivityRow[] =>
  inputDockVisible && Arr.some(rows, onScreenQuestion) ? offScreenRows(rows) : rows;

const RECENT_FAILURE_MS = 10 * 60_000;

/** Identifies one outcome of an item, so a later failure of the same item counts as new. */
export const activityInspectionKey = (row: ActivityRow): string => `${row.key}\u0000${row.generation}\u0000${row.revision}`;

const recentFailure = (row: ActivityRow, now: number | undefined): boolean =>
  now === undefined || now - (row.endedAt ?? row.updatedAt ?? now) < RECENT_FAILURE_MS;

/**
 * Failures the live checklist no longer lists because their work has finished. They stay countable until the user inspects them in Activity, or for ten
 * minutes, so a failure never silently disappears from view.
 */
export const hiddenWidgetFailures = (rows: readonly ActivityRow[], now: number | undefined, inspected?: ReadonlySet<string>): readonly ActivityRow[] => {
  const listed = new Set(Arr.flatMap(checklist(rows), (entry) => (entry.type === "member" ? [entry.row.key] : [])));
  return Arr.filter(
    rows,
    (row) => row.status === "failed" && !listed.has(row.key) && recentFailure(row, now) && inspected?.has(activityInspectionKey(row)) !== true,
  );
};

/** Whether a clock step from `previous` to `now` retires a failure line, needing a repaint. */
export const widgetFailuresExpire = (rows: readonly ActivityRow[], previous: number, now: number): boolean =>
  Arr.some(rows, (row) => row.status === "failed" && recentFailure(row, previous) && !recentFailure(row, now));

export function activityWidgetHeight(rows: readonly ActivityRow[], terminalRows: number): number {
  const failures = Arr.countBy(checklist(rows), isFailedEntry);
  return Math.max(1, Math.min(Math.floor(terminalRows / 2), Math.max(8, failures + 4)));
}

const sectionSlot = (heading: GroupedActivityRow) => ({ heading, candidates: Arr.empty<GroupedActivityRow>(), offered: 0, allocated: 0 });

export function activityWidgetSections(
  rows: readonly ActivityRow[],
  maxRows = 8,
  options: WidgetOptions & WidgetAllocation = {},
): readonly ActivityWidgetSection[] {
  // The checklist is in preorder: every folded branch hides exactly the deeper rows that follow.
  const slots: ReturnType<typeof sectionSlot>[] = [];
  let folded = Infinity;
  for (const entry of checklist(rows)) {
    const collapsed = options.collapsed?.has(entry.id);
    if (entry.depth <= folded) folded = collapsed ? entry.depth : Infinity;
    const visible = collapsed ? { ...entry, expanded: false } : entry;
    if (entry.type === "section") slots.push(sectionSlot(visible));
    else {
      const slot = slots.at(-1);
      if (!slot) continue;
      slot.offered++;
      if (entry.depth <= folded) slot.candidates.push(visible);
    }
  }
  const budget = Math.max(0, maxRows - (options.reserved ?? Number(needsYou(rows).length > 0)));
  // Each section starts with a stand-in line, which its last member replaces.
  let used = slots.length;
  while (true) {
    let changed = false;
    for (const slot of slots) {
      const next = slot.allocated + 1;
      if (next > slot.candidates.length) continue;
      const cost = next === slot.offered ? 0 : 1;
      if (used + cost > budget) continue;
      slot.allocated = next;
      used += cost;
      changed = true;
    }
    if (!changed) break;
  }
  return Arr.map(slots, ({ heading, candidates, offered, allocated }) => ({
    heading,
    entries: candidates.slice(0, allocated),
    omittedRows: offered - allocated,
  }));
}
