import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { countLabel } from "pi-cosmic-core/display";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { MAIN_AGENT_ID } from "../run/agent-messaging.ts";
import { runStall, runStallLabel } from "../run/stall.ts";
import { managerDensity, type ManagerDensity, type ManagerStatusColor, clipToWidth, SPINNER_FRAME_MS, spinnerFrameAt } from "pi-cosmic-ui/manager";
import { paintFacts } from "pi-cosmic-ui/tool";
import { isActiveRunState, isTerminalRunState, type SubagentProjection, type SubagentRunView } from "../run/model.ts";
import { aggregateUsage } from "./metrics.ts";
import { duplicateRunNames, formatSessionAge, projectRunModel, projectRunRoutePresentation, shortRunId } from "./run-presentation.ts";
import { projectFleetTree, runTreeBranch, type FleetTreeRow } from "./run-tree-rows.ts";
import { runLiveActivity, runNameLookup, type RunNameLookup } from "./run-live-activity.ts";
import { runRowStateLabel, runStateColor, runStateGlyph } from "./run-state.ts";

export type SubagentActivityAwaitMode = "all_finished" | "any_finished";

export interface SubagentActivityPresentationSnapshot {
  readonly starts: ReadonlyArray<{ readonly requestedCount: number }>;
  readonly awaits: ReadonlyArray<{ readonly runIds: ReadonlyArray<string>; readonly until: SubagentActivityAwaitMode }>;
}

export const EMPTY_ACTIVITY_PRESENTATION: SubagentActivityPresentationSnapshot = Object.freeze({ starts: [], awaits: [] });

/**
 * How long a run's latest agent message replaces its tool activity. Eight seconds leaves time to read a one-line preview across several refreshes without
 * hiding tool activity for long.
 */
export const RECENT_MESSAGE_WINDOW_MS = 8_000;
const MESSAGE_PREVIEW_CHARS = 240;
const MIN_CLIPPED_MESSAGE_WIDTH = 16;
// Narrower than this, a clipped activity says too little to keep beside the profile.
const MIN_CLIPPED_ACTIVITY_WIDTH = 10;

export interface RunMessagePreview {
  readonly direction: "in" | "out";
  /** The other agent's display name, `main`, or its run ID once evicted; terminal-safe. */
  readonly peer: string;
  /** Terminal-safe single-line text, bounded but not yet fitted to a row. */
  readonly text: string;
  readonly createdAt: number;
}

interface RunMessageSummary {
  readonly count: number;
  readonly latest?: RunMessagePreview | undefined;
}

export interface SubagentActivityPanelProjection {
  readonly rows: ReadonlyArray<FleetTreeRow>;
  readonly trackedRuns: ReadonlyArray<SubagentRunView>;
  readonly trackedRunIds: ReadonlySet<string>;
  readonly awaitedRunIds: ReadonlySet<string>;
  readonly awaitedRuns: ReadonlyArray<SubagentRunView>;
  /** Display names by run ID, for rows that name the runs they wait on. */
  readonly nameOf: RunNameLookup;
  /** Message counts and latest previews for included runs that sent or received any. */
  readonly messages: ReadonlyMap<string, RunMessageSummary>;
  readonly presentation: SubagentActivityPresentationSnapshot;
}

const latestMessagePreview = (run: SubagentRunView, runsById: ReadonlyMap<string, SubagentRunView>): RunMessagePreview | undefined => {
  const event = Option.getOrUndefined(Arr.findLast(run.sessionEvents, (candidate) => candidate.type === "notice" && candidate.kind === "message"));
  if (event?.type !== "notice" || event.kind !== "message") return undefined;
  const peer = event.peer === MAIN_AGENT_ID ? MAIN_AGENT_ID : (runsById.get(event.peer)?.name ?? event.peer);
  return {
    direction: event.direction,
    peer: sanitizeTerminalLine(peer),
    text: sanitizeTerminalLine(Fn.pipe(event.text, Str.slice(0, MESSAGE_PREVIEW_CHARS))),
    createdAt: event.createdAt,
  };
};

/** The number of active runs beneath each run, counted once per ancestor. */
export const activeDescendantCounts = (runs: ReadonlyArray<SubagentRunView>): ReadonlyMap<string, number> => {
  const parents = new Map(Arr.map(runs, (run) => [run.id, run.parentRunId] as const));
  const counts = new Map<string, number>();
  for (const run of runs) {
    if (!isActiveRunState(run.state)) continue;
    const seen = new Set([run.id]);
    let parent = parents.get(run.id);
    while (parent !== undefined && parent !== "root" && !seen.has(parent)) {
      seen.add(parent);
      counts.set(parent, (counts.get(parent) ?? 0) + 1);
      parent = parents.get(parent);
    }
  }
  return counts;
};

export const activityWaits = (presentation: SubagentActivityPresentationSnapshot) => new Set(Arr.flatMap(presentation.awaits, (lease) => lease.runIds));

/** The run's latest message while it is recent; small clock differences count as recent. */
export const recentRunMessage = (panel: SubagentActivityPanelProjection, runId: string, now: number): RunMessagePreview | undefined => {
  const latest = panel.messages.get(runId)?.latest;
  return latest && Math.abs(now - latest.createdAt) < RECENT_MESSAGE_WINDOW_MS ? latest : undefined;
};

export const runMessageCount = (panel: SubagentActivityPanelProjection, runId: string): number => panel.messages.get(runId)?.count ?? 0;

export const projectSubagentActivityPanel = (
  projection: SubagentProjection,
  presentation: SubagentActivityPresentationSnapshot = EMPTY_ACTIVITY_PRESENTATION,
): SubagentActivityPanelProjection => {
  const trackedRuns = Arr.filter(projection.runs, (run) => isActiveRunState(run.state));
  const trackedRunIds = new Set(Arr.map(trackedRuns, (run) => run.id));
  const descendants = activeDescendantCounts(projection.runs);
  const runsById = new Map(Arr.map(projection.runs, (run) => [run.id, run]));
  const includedRuns = Fn.pipe(
    projection.runs,
    Arr.filter((run) => trackedRunIds.has(run.id) || descendants.has(run.id)),
    // The sort is stable, so runs started together keep the projection's admission order.
    Arr.sortWith((run) => run.startedAt, Order.Number),
  );
  const awaitedRunIds = activityWaits(presentation);
  const messages = new Map<string, RunMessageSummary>();
  for (const run of includedRuns) {
    const latest = latestMessagePreview(run, runsById);
    const count = run.messageCount ?? 0;
    if (count > 0 || latest) messages.set(run.id, { count, ...(latest && { latest }) });
  }
  return {
    rows: projectFleetTree(includedRuns, "root").rows,
    trackedRuns,
    trackedRunIds,
    awaitedRunIds,
    awaitedRuns: Arr.filter(projection.runs, (run) => awaitedRunIds.has(run.id)),
    nameOf: runNameLookup(projection.runs),
    messages,
    presentation,
  };
};

export const hasSubagentActivityPanelContent = (
  projection: SubagentProjection,
  presentation: SubagentActivityPresentationSnapshot = EMPTY_ACTIVITY_PRESENTATION,
): boolean => Arr.some(projection.runs, (run) => isActiveRunState(run.state)) || presentation.starts.length > 0 || presentation.awaits.length > 0;

export type SubagentUiRefreshCadence = typeof SPINNER_FRAME_MS | 1_000;

// Recent messages need no cadence of their own: only tracked runs show them, and every tracked
// state refreshes at least once a second, so a message leaves its row within a second of expiring.
export const subagentActivityPanelCadence = ({ trackedRuns }: SubagentActivityPanelProjection): SubagentUiRefreshCadence | undefined => {
  if (Arr.some(trackedRuns, (run) => run.state === "starting" || run.state === "running")) return SPINNER_FRAME_MS;
  if (Arr.some(trackedRuns, (run) => isActiveRunState(run.state))) return 1_000;
  return undefined;
};

const runElapsed = (run: SubagentRunView, now: number): string => formatSessionAge(run.endedAt ?? now, run.startedAt);

/**
 * What a run is doing, phrased as the shared Activity row phrases it: `running bash · sleep 25`. A pause is its `‖` alone; `waiting for reply` stays beside the
 * shared `?`.
 */
const runActivity = (run: SubagentRunView, panel: SubagentActivityPanelProjection): string => {
  if (run.state === "waiting_for_parent" || run.state === "paused") return runRowStateLabel(run.state) ?? "";
  return sanitizeTerminalLine(runLiveActivity(run, panel.nameOf) ?? "");
};

const panelHeader = ({ trackedRuns, awaitedRuns, presentation: { awaits, starts } }: SubagentActivityPanelProjection, width: number, theme: Theme): string => {
  const parts: { priority: number; text: string; narrow?: string | undefined }[] = [];
  // Higher priorities give way first. Try a shorter form (84k tok) before dropping a fact.
  const add = (priority: number, tone: ManagerStatusColor, text: string, narrow?: string) =>
    parts.push({ priority, text: theme.fg(tone, text), narrow: narrow === undefined ? undefined : theme.fg(tone, narrow) });
  const finishedIds = new Set(Arr.flatMap(awaitedRuns, (run) => (isTerminalRunState(run.state) ? [run.id] : [])));
  if (awaits.length > 1) add(2, "accent", `${awaits.length} waits`);
  for (const awaiting of awaits) {
    const runIds = [...new Set(awaiting.runIds)];
    const finished = Arr.filter(runIds, (runId) => finishedIds.has(runId)).length;
    add(
      1,
      "accent",
      awaiting.until === "any_finished"
        ? `first of ${runIds.length}`
        : awaits.length === 1
          ? `${finished}/${runIds.length} awaited`
          : `all ${finished}/${runIds.length}`,
    );
  }
  const launching = Arr.reduce(starts, 0, (n, lease) => n + lease.requestedCount);
  const waiting = Arr.filter(trackedRuns, (run) => run.state === "waiting_for_parent").length;
  const paused = Arr.filter(trackedRuns, (run) => run.state === "paused").length;
  const active = trackedRuns.length - waiting - paused;
  if (launching > 0) add(1, "accent", `launching ${launching}`);
  if (active > 0) add(2, "muted", `${active} active`);
  if (waiting) add(0, runStateColor("waiting_for_parent"), `${waiting} waiting for reply`);
  if (paused) add(0, runStateColor("paused"), `${paused} paused`);
  const usage = aggregateUsage(trackedRuns);
  if (usage) add(4, "muted", usage, aggregateUsage(trackedRuns, "compact"));

  const title = theme.fg("success", "Subagents");
  const command = theme.fg("dim", "/subagents");
  const separator = theme.fg("dim", " · ");
  for (;;) {
    const line = Arr.join([title, ...Arr.map(parts, (part) => part.text), command], separator);
    if (visibleWidth(line) <= width) return line;
    if (!parts.length) return clipToWidth(command, width, "");
    const priority = Math.max(...Arr.map(parts, (part) => part.priority));
    const index = Option.getOrThrow(Arr.findLastIndex(parts, (part) => part.priority === priority));
    const part = parts[index];
    if (part?.narrow !== undefined) parts.splice(index, 1, { priority, text: part.narrow });
    else parts.splice(index, 1);
  }
};

const activityIdentity = (
  row: FleetTreeRow,
  panel: SubagentActivityPanelProjection,
  theme: Theme,
  now: number,
  duplicates: ReadonlySet<string>,
  ancestorOnly: boolean,
): string => {
  const { run } = row;
  const identityColor = ancestorOnly ? "dim" : runStateColor(run.state);
  const branch = runTreeBranch(row);
  const awaited = panel.awaitedRunIds.has(run.id) ? "◎ " : "";
  const name = sanitizeTerminalLine(run.name);
  const stateIdentity = `${awaited}${runStateGlyph(run.state, spinnerFrameAt(now))} ${name}`;
  const id = duplicates.has(run.name) ? `${theme.fg("dim", " · ")}${theme.fg(ancestorOnly ? "dim" : "muted", shortRunId(sanitizeTerminalLine(run.id)))}` : "";
  return `${theme.fg("success", branch)}${theme.fg(identityColor, stateIdentity)}${id}`;
};

/** The latest message: `→` to the peer it was sent to, `←` from the peer it came from. */
const messageActivity = (message: RunMessagePreview): string => `${message.direction === "out" ? "→" : "←"} ${message.peer}: "${message.text}"`;

const ELAPSED_GAP = 2;

const renderActivityRow = (
  row: FleetTreeRow,
  panel: SubagentActivityPanelProjection,
  width: number,
  density: ManagerDensity,
  theme: Theme,
  now: number,
  duplicates: ReadonlySet<string>,
): string => {
  const { run } = row;
  const ancestorOnly = !panel.trackedRunIds.has(run.id);
  const identity = activityIdentity(row, panel, theme, now, duplicates, ancestorOnly);
  const separator = theme.fg("dim", " · ");
  const color = ancestorOnly ? "dim" : "muted";
  const { profile } = projectRunRoutePresentation(run);
  const { model, detail } = projectRunModel(run);
  const routed = (text: string) => `${theme.fg(color, profile)}${theme.fg("dim", " → ")}${paintFacts(theme, text, color)}`;
  const full = routed(detail ? `${model}:${detail}` : model);
  const short = routed(model);
  const compact = theme.fg(color, model);
  const stall = ancestorOnly ? undefined : runStall(run, now);
  const message = stall || ancestorOnly ? undefined : recentRunMessage(panel, run.id, now);
  const activity = stall ? runStallLabel(stall) : message ? messageActivity(message) : ancestorOnly ? "" : runActivity(run, panel);
  const tone =
    stall !== undefined
      ? "warning"
      : message === undefined && (run.state === "waiting_for_parent" || run.state === "paused")
        ? runStateColor(run.state)
        : "accent";
  const themedActivity = activity ? theme.fg(tone, activity) : "";
  const age = ancestorOnly ? "" : runElapsed(run, now);
  const themedElapsed = age ? theme.fg("dim", age) : undefined;
  const messageCount = ancestorOnly ? 0 : runMessageCount(panel, run.id);
  const messages = messageCount > 0 ? theme.fg("muted", countLabel(messageCount, "message")) : "";
  // As in the shared Activity widget, the activity text clips with `…` first, then the model's
  // qualifiers go, then the activity, then the profile; `provider/model` and elapsed time stay.

  const fit = (parts: string[], elapsed: string | undefined, clipLastAt?: number) => {
    const fields = Arr.filter(parts, Str.isNonEmpty);
    const last = fields.pop();
    if (!last) return undefined;
    const prefix = Arr.join([identity, ...fields, ""], separator);
    const right = elapsed ? visibleWidth(elapsed) : 0;
    const available = width - visibleWidth(prefix) - (elapsed ? right + ELAPSED_GAP : 0);
    let left = prefix + last;
    if (visibleWidth(left) > width - (elapsed ? right + ELAPSED_GAP : 0)) {
      if (clipLastAt === undefined || available < clipLastAt) return undefined;
      left = prefix + clipToWidth(last, available);
    }
    if (!elapsed) return left;
    const gap = Math.max(ELAPSED_GAP, width - visibleWidth(left) - right);
    return left + Fn.pipe(" ", Str.repeat(gap)) + elapsed;
  };
  const withActivity = (route: string) => (themedActivity ? fit([route, themedActivity], themedElapsed, MIN_CLIPPED_ACTIVITY_WIDTH) : undefined);
  // A stall warning or recent message outranks the route when the row is too narrow for both.
  const urgent = (elapsed?: string) => (stall || message ? fit([themedActivity], elapsed, MIN_CLIPPED_MESSAGE_WIDTH) : undefined);
  const fitted =
    fit([full, themedActivity, messages], themedElapsed) ??
    withActivity(full) ??
    withActivity(short) ??
    urgent(themedElapsed) ??
    urgent() ??
    fit([full], themedElapsed) ??
    fit([short], themedElapsed) ??
    fit([compact], themedElapsed) ??
    fit([compact], undefined);
  if (fitted !== undefined) return fitted;
  if (width < 12) return clipToWidth(identity, width, "");
  const minimumIdentityWidth = density === "narrow" ? 6 : 8;
  const maximumRouteWidth = width - minimumIdentityWidth - visibleWidth(separator);
  if (maximumRouteWidth < 8) return clipToWidth(identity, width, "");
  const routeWidth = Math.min(visibleWidth(compact), maximumRouteWidth);
  const identityWidth = width - routeWidth - visibleWidth(separator);
  return `${clipToWidth(identity, identityWidth, "")}${separator}${clipToWidth(compact, routeWidth, "")}`;
};

export const renderProjectedSubagentActivityPanel = (panel: SubagentActivityPanelProjection, width: number, theme: Theme, now: number): string[] => {
  const safeWidth = Math.max(0, Math.floor(width));
  const { starts, awaits } = panel.presentation;
  if (safeWidth === 0 || (panel.rows.length === 0 && starts.length === 0 && awaits.length === 0)) return [];
  const inset = safeWidth > 1 ? " " : "";
  const contentWidth = safeWidth - visibleWidth(inset);
  const density = managerDensity(safeWidth);
  const duplicates = duplicateRunNames(Arr.map(panel.rows, ({ run }) => run));
  return [
    `${inset}${panelHeader(panel, contentWidth, theme)}`,
    ...Arr.map(panel.rows, (row) => `${inset}${renderActivityRow(row, panel, contentWidth, density, theme, now, duplicates)}`),
  ];
};
