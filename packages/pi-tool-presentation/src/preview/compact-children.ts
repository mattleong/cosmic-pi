import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { compactSettledStatus, type CompactChild, type CompactSummary } from "../tools/compact-summary";
import { layoutCompactRow, layoutExpandedCompactHeading, type CompactRowInput } from "./compact-row";
import { compactIssueText, renderCompactDetails, renderCompactIssues, wrapHanging } from "./compact-issues";
import { formatDuration, countLabel, formatCount } from "pi-cosmic-core/display";
import { clipToWidth } from "pi-cosmic-ui/manager";

const MAX_CHILDREN = 5;

// Active calls lead, then problems, then calls awaiting a reply or decision, then routine ones.
function priority(child: CompactChild): number {
  if (child.status === "pending" || child.status === "running") return 0;
  const status = compactSettledStatus({ subject: "", outcome: child.status, issues: child.issues ?? [] });
  if (status === "attention") return 2;
  return status === "error" || status === "warning" || status === "uncertain" || status === "cancelled" ? 1 : 3;
}

export function selectCompactChildren(children: NonNullable<CompactSummary["children"]>, limit = MAX_CHILDREN) {
  const entries = Fn.pipe(
    Arr.map(children.entries, (entry, index) => ({ entry, index, rank: priority(entry) })),
    // Most recent first within each priority; restore input order after selection.
    Arr.reverse,
    Arr.sortWith((item) => item.rank, Order.Number),
    Arr.take(limit),
    Arr.sortWith((item) => item.index, Order.Number),
    Arr.map(({ entry }) => entry),
  );
  const hiddenFailed =
    Arr.filter(children.entries, (entry) => entry.status === "error").length - Arr.filter(entries, (entry) => entry.status === "error").length;
  return { entries, omitted: Math.max(0, children.total - entries.length), hiddenFailed };
}

export function renderCompactChildren(
  children: CompactSummary["children"],
  theme: Theme,
  width: number,
  options: { animationFrame?: number | undefined; timingEnabled?: boolean | undefined; layout?: "tree" | "flat" | "expanded"; all?: boolean } = {},
): string[] {
  if (!children || width <= 0) return [];
  const flat = options.layout === "flat";
  const expanded = flat || options.layout === "expanded";
  const { entries, omitted, hiddenFailed } =
    options.all || children.showAll
      ? { entries: children.entries, omitted: Math.max(0, children.total - children.entries.length), hiddenFailed: 0 }
      : selectCompactChildren(children);
  const rows =
    flat && omitted > 0 ? wrapHanging(`… ${countLabel(omitted, "call")} not listed`, width, "", "", 0, { style: (row) => theme.fg("dim", row) }) : [];
  Arr.forEach(entries, (entry, index) => {
    const branch = index === entries.length - 1 && omitted === 0 ? "└─" : "├─";
    const prefix = flat || width < 8 ? "" : theme.fg("dim", `${expanded ? "" : "  "}${branch} `);
    const room = width - visibleWidth(prefix);
    if (expanded) {
      const rail = prefix ? theme.fg("dim", branch === "├─" ? "│  " : "   ") : "";
      const heading = layoutExpandedCompactHeading(childRowInput(entry, "", true, options), theme, room);
      Arr.forEach(heading.rows, (line, i) => rows.push(clipToWidth((i === 0 ? prefix : rail) + line, width, "")));
      const details = [...renderCompactIssues(entry.issues, theme, room, true), ...renderCompactDetails(entry.details, theme, room)];
      rows.push(...Arr.map(details, (line) => rail + line));
      return;
    }
    const issue = compactIssueText(entry.issues ?? []);
    const issueLabel = issue ? theme.fg(issue.color, issue.text) : "";
    const { row, issueShown } = layoutCompactRow(childRowInput(entry, issueLabel, false, options), theme, room);
    rows.push(clipToWidth(`${prefix}${row}`, width, ""));
    if (issue && !issueShown) {
      const rail = theme.fg("dim", branch === "├─" ? "  │    " : "       ");
      rows.push(...wrapHanging(issue.text, width, rail, rail, 8, { style: (line) => theme.fg(issue.color, line) }));
    }
  });
  if (!flat && omitted > 0) rows.push(...omissionRows(omitted, hiddenFailed, children.noun ?? "call", theme, width));
  return rows;
}

function childRowInput(
  entry: CompactChild,
  issueLabel: string,
  expanded: boolean,
  options: { readonly animationFrame?: number | undefined; readonly timingEnabled?: boolean | undefined },
): CompactRowInput {
  return {
    name: entry.label,
    phase: entry.status === "pending" || entry.status === "running" ? entry.status : "settled",
    status: entry.status,
    nested: true,
    summary: { ...entry, subject: entry.subject ?? "" },
    issueLabel: issueLabel || undefined,
    duration: entry.durationMs === undefined ? undefined : formatDuration(entry.durationMs),
    elapsedMs: entry.durationMs,
    timingEnabled: options.timingEnabled ?? true,
    animationFrame: options.animationFrame ?? 0,
    expanded,
  };
}

function omissionRows(omitted: number, hiddenFailed: number, noun: string, theme: Theme, width: number): string[] {
  const branch = theme.fg("dim", "  └─ ");
  const more = `… ${countLabel(omitted, `more ${noun}`)}`;
  const failed = hiddenFailed > 0 ? `${formatCount(hiddenFailed)} failed` : "";
  const dim = (row: string) => theme.fg("dim", row);
  const error = (row: string) => theme.fg("error", row);
  const single = branch + dim(more) + (failed ? `${dim(" · ")}${error(failed)}` : "");
  if (visibleWidth(single) <= width) return [single];
  const spaces = Fn.pipe(" ", Str.repeat(visibleWidth(branch)));
  const rows = wrapHanging(more, width, branch, spaces, 8, { style: dim });
  // A fact that moves to its own row starts with its separator.
  const continued = `· ${failed}`;
  return failed
    ? rows.concat(
        wrapHanging(continued, width, spaces, spaces, visibleWidth(continued), {
          style: (row) => (Fn.pipe(row, Str.startsWith("· ")) ? `${dim("· ")}${error(Fn.pipe(row, Str.slice(2)))}` : error(row)),
        }),
      )
    : rows;
}
