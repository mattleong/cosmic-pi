import { visibleWidth } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import {
  managerActivityGlyph,
  managerNoticeColor,
  managerNoticeGlyph,
  clipToWidth,
  spinnerFrameAt,
  type ManagerStatusColor,
} from "../manager/chrome.ts";
import { paintFacts } from "../tool/presentation.ts";
import { activityAttentionLabels, needsYou } from "./attention.ts";
import { activityPath, isFinished, type ActivityRow } from "./model.ts";
import {
  activeWorkLabels,
  addGroupSummaries,
  endedWorkLabels,
  summarizeGroup,
  type GroupSummary,
} from "./group-summary.ts";
import {
  activityWidgetSections,
  hiddenWidgetFailures,
  widgetRows,
  type ActivityWidgetSection,
  type WidgetOptions,
} from "./widget-projection.ts";
import { groupedMemberLines } from "./row-line.ts";

export const activityStartupGlyph = (
  rows: readonly ActivityRow[],
  starting: number,
  now = 0,
): string =>
  starting > 0 && !Arr.some(rows, (row) => !isFinished(row))
    ? managerActivityGlyph("pending", spinnerFrameAt(now))
    : "";
export function activityOwnerLabel(
  rows: readonly ActivityRow[],
  row: ActivityRow,
  width: number,
): string {
  const parts = Arr.map(activityPath(rows, row.key), (item) => item.title);
  const full = Arr.join(parts, " › ");
  if (visibleWidth(full) <= width) return full;
  while (parts.length > 1) {
    parts.shift();
    const suffix = `… › ${Arr.join(parts, " › ")}`;
    if (visibleWidth(suffix) <= width) return suffix;
  }
  return clipToWidth(parts[0] ?? "", Math.max(0, width), "…");
}

/**
 * Stands in for rows the widget can't show: `… 9 more · 1 needs your input · 3 running`. As room
 * runs out, ended work goes first, then the live-work breakdown; attention stays longest.
 */
const widgetGroupLine = (summary: GroupSummary, width: number, hidden: number): string => {
  const lead = hidden ? `… ${hidden} more` : "…";
  const attention = activityAttentionLabels(summary.attention);
  const { user, parent, blocked, failed } = summary.attention;
  const attentionTotal = user + parent + blocked + failed;
  const active = summary.running + summary.pending + summary.stopping;
  const awaited = summary.awaited ? [`${summary.awaited} awaited`] : [];
  const tiers: ReadonlyArray<readonly string[]> = [
    [...attention, ...endedWorkLabels(summary), ...activeWorkLabels(summary), ...awaited],
    [...attention, ...activeWorkLabels(summary)],
    [...attention, ...(active ? [`${active} active`] : awaited)],
    attention,
    attentionTotal
      ? [`${attentionTotal} ${attentionTotal === 1 ? "needs" : "need"} attention`]
      : [],
    [],
  ];
  const line = (facts: readonly string[]) =>
    facts.length ? `${lead}${hidden ? " · " : " "}${Arr.join(facts, " · ")}` : lead;
  return clipToWidth(
    Option.getOrElse(
      Arr.findFirst(Arr.map(tiers, line), (candidate) => visibleWidth(candidate) <= width),
      () => line(attention),
    ),
    width,
    "…",
  );
};

const overflowSummary = (
  sections: readonly ActivityWidgetSection[],
  foldedFailures: readonly ActivityRow[],
  shownInput: readonly ActivityRow[],
): GroupSummary => {
  const total = Arr.reduce(sections, summarizeGroup(foldedFailures), (summary, section) =>
    addGroupSummaries(summary, section.heading.summary),
  );
  // In overflow no members fit, so the input heading accounts for every user wait.
  return shownInput.length
    ? {
        ...total,
        items: total.items - total.attention.user,
        awaited: total.awaited - Arr.countBy(shownInput, (row) => row.awaited === true),
        attention: { ...total.attention, user: 0 },
      }
    : total;
};

const sectionLines = (
  section: ActivityWidgetSection,
  width: number,
  options: WidgetOptions,
  style: (text: string) => string,
): string[] => {
  const lines = Arr.flatMap(section.entries, (entry) =>
    entry.type === "member" ? groupedMemberLines(entry, width, options, "widget") : [],
  );
  if (section.omittedRows)
    lines.push(style(widgetGroupLine(section.heading.summary, width, section.omittedRows)));
  return lines;
};

const shownKeys = (sections: readonly ActivityWidgetSection[]): ReadonlySet<string> =>
  new Set(
    Arr.flatMap(sections, ({ entries }) =>
      Arr.flatMap(entries, (entry) => (entry.type === "member" ? [entry.row.key] : [])),
    ),
  );

const paint = (options: WidgetOptions, tone: ManagerStatusColor, text: string): string =>
  options.theme?.fg(tone, text) ?? text;

const needsYouLine = (
  rows: readonly ActivityRow[],
  waiting: readonly ActivityRow[],
  width: number,
  options: WidgetOptions,
): string | undefined => {
  const first = waiting[0];
  if (!first) return undefined;
  const glyph = managerNoticeGlyph("attention");
  const prefix = `Needs your input${waiting.length > 1 ? ` (${waiting.length})` : ""}: `;
  const label = activityOwnerLabel(rows, first, Math.max(0, width - prefix.length - 2));
  return `${paint(options, managerNoticeColor("attention"), glyph)} ${paint(options, "muted", `${prefix}${label}`)}`;
};

const failureLine = (
  failures: readonly ActivityRow[],
  width: number,
  options: WidgetOptions,
): string | undefined => {
  const only = failures.length === 1 ? failures[0] : undefined;
  if (!failures.length) return undefined;
  const where = " · /activity";
  // One failure's `✗` says it failed; a count still needs the word.
  const subject = only
    ? clipToWidth(only.title, Math.max(4, width - where.length - 4), "…")
    : `${failures.length} failed`;
  return `${paint(options, "error", managerActivityGlyph("failed"))} ${paint(options, "muted", `${subject}${where}`)}`;
};

export function renderActivityWidget(
  published: readonly ActivityRow[],
  width: number,
  maxRows = 8,
  options: WidgetOptions = {},
): string[] {
  if (width <= 0 || maxRows <= 0) return [];
  const rows = widgetRows(published, options.inputDockVisible);
  const urgent = needsYou(rows);
  const failures = hiddenWidgetFailures(rows, options.now, options.inspected);
  const reserved = Number(failures.length > 0);
  let sections = activityWidgetSections(rows, maxRows, { ...options, reserved });
  // Waiting rows the checklist already shows need no heading; only the unseen ones do.
  const unseen = () => {
    const shown = shownKeys(sections);
    return Arr.filter(urgent, (row) => !shown.has(row.key));
  };
  let waiting = unseen();
  if (waiting.length) {
    sections = activityWidgetSections(rows, maxRows, { ...options, reserved: reserved + 1 });
    waiting = unseen();
  }
  const style = (text: string) => (options.theme ? paintFacts(options.theme, text, "muted") : text);
  const lines: string[] = [];
  const heading = needsYouLine(rows, waiting, width, options);
  const overflow = sections.length + Number(heading !== undefined) + reserved > maxRows;
  // One row must stand in for all sections. If necessary fold input, then failures, into it.
  const showHeading = heading !== undefined && maxRows > reserved + 1;
  if (showHeading) lines.push(heading);
  const foldFailures = overflow && maxRows === 1;
  if (overflow) {
    const summary = overflowSummary(
      sections,
      foldFailures ? failures : [],
      showHeading ? waiting : [],
    );
    if (summary.items) lines.push(style(widgetGroupLine(summary, width, summary.items)));
  } else {
    for (const section of sections) lines.push(...sectionLines(section, width, options, style));
  }
  const starting = options.starting ?? 0;
  if (!lines.length && starting > 0 && maxRows > reserved)
    lines.push(style(`Subagents ${activityStartupGlyph(rows, starting, options.now)}`));
  const failure = foldFailures ? undefined : failureLine(failures, width, options);
  if (failure) lines.push(failure);
  return Arr.map(lines.slice(0, maxRows), (line) => clipToWidth(line, width, ""));
}
