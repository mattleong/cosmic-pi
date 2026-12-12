import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { formatElapsed } from "pi-cosmic-core/display";
import * as Chrome from "../manager/chrome.ts";
import * as Attention from "./attention.ts";
import { isFinished, type ActivityRow } from "./model.ts";
import type { GroupedActivityRow } from "./grouped-tree.ts";
import { renderActivityRowLines, STATUS_DROP, type ActivityStatusPart } from "./row-render.ts";

const REASON_WIDTH = 32;
const REASON_MINIMUM_WIDTH = 10;

export interface ActivityMark {
  readonly glyph: string;
  readonly color: Chrome.ManagerStatusColor;
  /** What the glyph says in words, which the row then leaves out of its status. */
  readonly meaning: Chrome.StatusGlyphMeaning | undefined;
}
export const activityMark = (row: ActivityRow, now = 0): ActivityMark => {
  if (row.status === "needs-input") return { glyph: Chrome.managerNoticeGlyph("attention"), color: Chrome.managerNoticeColor("attention"), meaning: undefined };
  if (row.status === "blocked") return { glyph: Chrome.managerNoticeGlyph("warning"), color: "warning", meaning: undefined };
  // Queued work and questions waiting their turn share the suite's single queued glyph.
  if (Attention.activityAwaitingTurn(row)) return { glyph: "○", color: "muted", meaning: "queued" };
  const kind = row.status === "cancelled" ? "stopped" : row.status;
  return {
    glyph: Chrome.managerActivityGlyph(kind, Chrome.spinnerFrameAt(now)),
    color: Chrome.managerActivityColor(kind),
    meaning: Chrome.managerActivityMeaning(kind),
  };
};
/** Longer spans come from a skewed clock or a missing start, such as `startedAt: 1`, not real work. */
const MAX_ACTIVITY_SPAN = 7 * 24 * 60 * 60 * 1_000;

/** The span between two activity times, or `undefined` when it is negative or implausibly long. */
export const activitySpan = (later: number, earlier: number): number | undefined => {
  const span = later - earlier;
  return Number.isFinite(span) && span >= 0 && span <= MAX_ACTIVITY_SPAN ? span : undefined;
};

export const activityElapsed = (row: ActivityRow, now?: number, compact = false): string => {
  if (row.startedAt === undefined) return "";
  const elapsed = activitySpan(row.endedAt ?? now ?? row.updatedAt ?? row.startedAt, row.startedAt);
  if (elapsed === undefined) return "";
  const text = formatElapsed(elapsed);
  return compact ? Str.split(text, " ")[0] : text;
};
/** An agent's model with what qualifies it, as `provider/model:effort ⚡ (fallback)`. */
export const activityModelLabel = (row: Pick<ActivityRow, "model" | "modelDetail">): string | undefined =>
  row.model ? (row.modelDetail ? `${row.model}:${row.modelDetail}` : row.model) : undefined;

/** An agent's profile and the model it runs on, joined as `explorer → provider/model:effort`. */
export const activityAgentIdentity = (row: Pick<ActivityRow, "profile" | "model" | "modelDetail">): string | undefined => {
  const model = activityModelLabel(row);
  return row.profile && model ? `${row.profile} → ${model}` : (row.profile ?? model);
};

// Agents name their profile instead; a question's glyph and status already say what it is.
const activityTypes = { agent: "subagent", command: "task", question: "" } as const;
export interface RowPaint {
  readonly now?: number | undefined;
  readonly theme?: Pick<Theme, "fg">;
}

// A row states in words only what its glyph doesn't. A hidden request that offers Resume
// says how to get back to it, in its producer's words.
function memberAttention(row: ActivityRow, meaning: Chrome.StatusGlyphMeaning | undefined, widget: boolean) {
  if (widget && row.status === "needs-input" && Arr.some(row.actions ?? [], (action) => action.id === "resume")) {
    const hint = Str.trim(row.summary ?? "");
    if (hint) return hint;
  }
  if (Attention.activityAttention(row) || row.status === "failed" || row.status === "paused" || Attention.activityQueued(row))
    return Chrome.withoutStatusGlyphWords(Attention.activityStatus(row), meaning) ?? "";
  return "";
}

/**
 * A folded branch's attention, one part per kind. Input the user owes stays longest; parent waits give way first, since the waiting agent's own row says so
 * once the branch opens.
 */
const warningParts = (counts: Attention.ActivityAttentionCounts): ActivityStatusPart[] =>
  Arr.flatMap(
    [
      ["user", undefined],
      ["parent", STATUS_DROP.elapsed],
      ["blocked", STATUS_DROP.state],
      ["failed", STATUS_DROP.state],
    ] as const,
    ([kind, drop]) =>
      Arr.map(Attention.activityAttentionLabels({ ...Attention.emptyAttention, [kind]: counts[kind] }), (text) => ({
        text,
        ...(drop !== undefined && { drop }),
      })),
  );

const memberStatus = (row: ActivityRow, attention: string, reason: string, width: number, now: number | undefined): ActivityStatusPart[] => {
  if (reason)
    return [
      { text: attention, drop: STATUS_DROP.progress },
      { text: reason, drop: STATUS_DROP.state, clip: REASON_MINIMUM_WIDTH },
    ];
  const elapsed = activityElapsed(row, now, width < 60);
  // An ended row's glyph says how it ended, so its bare duration reads as its run time.
  if (isFinished(row)) return [{ text: elapsed, drop: STATUS_DROP.elapsed }];
  // A row waiting for its parent's reply keeps its elapsed time when cramped; its `?` glyph still
  // says it is waiting.
  const waitWord = Attention.activityAttention(row) === "parent" ? { drop: STATUS_DROP.waitWord } : {};
  return [
    { text: attention, ...waitWord },
    { text: elapsed, lead: attention ? "· " : "", drop: STATUS_DROP.elapsed },
  ];
};

// A summary that only restates the status adds nothing beside it.
export const distinctSummary = (row: ActivityRow, firstLine = false) => {
  const value = row.summary ?? "";
  const summary = Str.trim(firstLine ? Str.split(value, "\n")[0] : value);
  return summary && Str.toLowerCase(summary) !== Str.toLowerCase(Attention.activityStatus(row)) ? summary : undefined;
};

/** A member row's lines: one in the widget, and in the manager two when its identity wraps. */
export function groupedMemberLines(
  entry: Extract<GroupedActivityRow, { readonly type: "member" }>,
  width: number,
  options: RowPaint,
  presentation: "manager" | "widget",
  focusedStyle?: (text: string) => string,
): readonly string[] {
  const { row } = entry;
  const interactive = presentation === "manager";
  const descendants = Attention.addAttention(entry.summary.attention, Attention.activityAttentionCounts(row), -1);
  const warnings = entry.expanded ? [] : warningParts(descendants);
  const { glyph, color, meaning } = activityMark(row, options.now);
  const attention = memberAttention(row, meaning, !interactive);
  const showReason = (!interactive && row.status === "failed") || (row.status === "cancelled" && row.startedAt === undefined);
  const reason = showReason ? Chrome.clipToWidth(Str.trim(row.summary ?? ""), Math.min(REASON_WIDTH, Math.floor(width / 3))) : "";
  const status = warnings.length ? warnings : memberStatus(row, attention, reason, width, options.now);
  const statusColor = warnings.length ? Attention.activityAttentionColor(descendants) : !interactive && !attention && !reason ? "muted" : color;
  const agent = row.kind === "agent";
  // The manager's section headings already name their rows' kind; the widget has none.
  const kind = interactive && entry.kindSection ? "" : activityTypes[row.kind];
  return renderActivityRowLines(
    {
      entry,
      kind,
      interactive,
      glyph,
      color,
      status,
      statusColor,
      statusSeparator: reason || warnings.length ? " · " : " ",
      profile: agent && row.profile ? row.profile : undefined,
      model: agent && row.model ? { name: row.model, label: activityModelLabel(row) ?? row.model } : undefined,
      activity: !interactive && row.status === "running" ? distinctSummary(row, true) : undefined,
    },
    width,
    options.theme,
    focusedStyle,
  );
}
