import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as Chrome from "pi-cosmic-ui/manager";
import { paintPath } from "../paths/display";
import { toolTitle } from "../tools/presentation";
import { paintFacts, TOOL_TITLE_COLOR, toolStatusColor } from "pi-cosmic-ui/tool";
import { escapeControlChars } from "../shared/terminal-text";
import { compactStatus, type CompactPhase, type CompactStatus, type CompactSummary } from "../tools/compact-summary";
import { elideSubject, FACT_CUT_SLACK, layoutCompactHeader, promotedFact, SUBJECT_MINIMUM } from "./compact-header";
import { wrapCommandLine, wrapPreviewHeading } from "./heading-wrap";
import { layoutTaggedHeading, type TaggableHeading } from "./heading-tag";
import { TIMING_VISIBLE_MS } from "./tool-timing";

/** Whether a summary's collapsed subject is its whole subject rather than a shorter form. */
export const showsWholeSubject = ({ compactSubject, subject }: Pick<CompactSummary, "compactSubject" | "subject">): boolean =>
  compactSubject === undefined || compactSubject === subject;

export function compactSingleLine(value: string): string {
  return Fn.pipe(value, escapeControlChars, Str.replace(/\s+/gu, " "), Str.trim);
}

export type CompactRowInput = {
  name: string;
  phase: CompactPhase;
  summary: CompactSummary;
  status?: CompactStatus;
  /** A nested call marks completed dispatches with a check and wraps its full target on expansion. */
  nested?: true;
  issueLabel?: string | undefined;
  duration?: string | undefined;
  elapsedMs?: number | undefined;
  timingEnabled?: boolean;
  animationFrame?: number | undefined;
  expanded?: boolean;
  /**
   * The width of the collapsed row this expanded heading replaces. The heading keeps the counter alternative that row shows there, though its frame leaves it
   * fewer columns.
   */
  collapsedWidth?: number | undefined;
  /** The tag that collapsed row draws, which leaves its counter less room. */
  collapsedExpandLabel?: string | undefined;
};

// Which way a delivered message went; failures and attention keep their own icons.
const MESSAGE_GLYPHS = { sent: "→", received: "←" } as const;
// An outcome that couldn't be confirmed; `?` belongs to questions awaiting a reply.
const UNCERTAIN_GLYPH = "≈";

const ACTIVITY_KINDS = { pending: "pending", running: "running", success: "done", error: "failed", cancelled: "stopped" } as const satisfies Record<
  string,
  Chrome.ManagerActivityKind
>;

/** What an open call waits on, which replaces its spinner: a reply wins over a queue. */
export const compactHold = (summary: Pick<CompactSummary, "waiting" | "queued"> | undefined): "waiting" | "queued" | undefined =>
  summary?.waiting ? "waiting" : summary?.queued ? "queued" : undefined;

export function compactStatusIcon(
  status: CompactStatus,
  theme: Theme,
  animationFrame = 0,
  messageIcon?: CompactSummary["messageIcon"],
  hold?: "waiting" | "queued",
): string {
  if (hold && (status === "pending" || status === "running"))
    return hold === "waiting"
      ? theme.fg(toolStatusColor("waiting"), Chrome.managerActivityGlyph("waiting"))
      : theme.fg("muted", Chrome.SUITE_STATUS_GLYPHS.queued);
  if (messageIcon && (status === "success" || status === "returned")) return theme.fg(status === "success" ? "success" : "muted", MESSAGE_GLYPHS[messageIcon]);
  if (status === "returned") return theme.fg("muted", "•");
  if (status === "uncertain") return theme.fg("warning", UNCERTAIN_GLYPH);
  if (status === "queued") return theme.fg("muted", Chrome.SUITE_STATUS_GLYPHS.queued);
  if (status === "paused") return theme.fg(Chrome.managerActivityColor("paused"), Chrome.managerActivityGlyph("paused"));
  if (status === "warning" || status === "attention") return theme.fg(toolStatusColor(status), Chrome.managerNoticeGlyph(status));
  const kind = ACTIVITY_KINDS[status];
  return theme.fg(toolStatusColor(kind), Chrome.managerActivityGlyph(kind, animationFrame));
}

/** Which of `STATUS_GLYPH_WORDS` the glyph {@link compactStatusIcon} draws for the same input says. */
function compactGlyphMeaning(
  status: CompactStatus,
  messageIcon: CompactSummary["messageIcon"],
  hold: "waiting" | "queued" | undefined,
): Chrome.StatusGlyphMeaning | undefined {
  if (hold && (status === "pending" || status === "running")) return hold === "queued" ? "queued" : undefined;
  if (messageIcon && (status === "success" || status === "returned")) return undefined;
  if (status === "returned") return undefined;
  if (status === "pending") return "running";
  if (status === "warning" || status === "attention") return undefined;
  if (status === "queued" || status === "paused" || status === "uncertain") return status;
  return ACTIVITY_KINDS[status];
}

export function renderCompactRow(input: CompactRowInput, theme: Theme, width: number): string {
  return layoutCompactRow(input, theme, width).row;
}

function compactRowDuration(input: CompactRowInput): string | undefined {
  const { elapsedMs } = input;
  const visible =
    input.timingEnabled !== false &&
    input.phase !== "pending" &&
    elapsedMs !== undefined &&
    Number.isFinite(elapsedMs) &&
    elapsedMs >= 0 &&
    (input.summary.showShortTiming === true || elapsedMs >= TIMING_VISIBLE_MS);
  return visible ? compactSingleLine(input.duration ?? "") : undefined;
}

// The check marks a completed dispatch without changing the child's reported outcome.
function rowGlyphStatus(input: CompactRowInput): CompactStatus {
  const status = input.status ?? compactStatus(input.phase, input.summary);
  return input.nested && status === "returned" ? "success" : status;
}

function compactRowPrefix(input: CompactRowInput, theme: Theme): string {
  const icon = compactStatusIcon(rowGlyphStatus(input), theme, input.animationFrame, input.summary.messageIcon, compactHold(input.summary));
  const action = compactSingleLine(input.summary.action ?? "");
  const title = compactSingleLine(input.name);
  return `${icon} ${theme.fg(TOOL_TITLE_COLOR, action ? `${title} ${action}` : title)}`;
}

function paintSubject(input: CompactRowInput, theme: Theme, subject: string): string {
  if (input.name === toolTitle("tool_search")) return theme.fg("accent", subject);
  if (!input.summary.pathSubject) return subject;
  if (input.name === toolTitle("grep") || input.name === toolTitle("find")) {
    const search = /^(.+) in (.+)$/u.exec(subject);
    if (search?.[1] && search[2]) return theme.fg("accent", search[1]) + theme.fg("muted", " in ") + paintPath(search[2], theme);
  }
  return paintPath(subject, theme);
}

export function compactRowSubject(summary: CompactSummary, expanded = false): string {
  const subject = expanded ? summary.subject : (summary.compactSubject ?? summary.subject);
  return summary.commandSubject ? Fn.pipe(subject, escapeControlChars, Str.replace(/[\r\n\t]+/gu, " "), Str.trim) : compactSingleLine(subject);
}

/** A laid-out compact row and the counter alternative it shows, if any. */
export interface CompactRowLayout extends TaggableHeading {
  readonly issueShown: boolean;
  readonly subjectComplete: boolean;
  readonly counter?: string | undefined;
}

const COMPACT_SEPARATOR = (theme: Theme) => theme.fg("dim", " · ");

function mutedParts(theme: Theme, values: readonly string[] | undefined, counts = false): string[] {
  return Arr.map(Arr.filter(Arr.map(values ?? [], compactSingleLine), Str.isNonEmpty), (text) => {
    // Only decorate ordinary leading counts. Problem and diff facts own their entire tone.
    const count = counts ? /^(\d[\d,]*)(?= (?!failed\b|needs?\b|of\b)\p{L})/u.exec(text)?.[1] : undefined;
    if (!count) return paintFacts(theme, text, "muted");
    return theme.fg("syntaxVariable", count) + paintFacts(theme, Fn.pipe(text, Str.slice(count.length)), "muted");
  });
}

const FACT_SEPARATOR = " · ";

/**
 * `values` without what only restates the row's status glyph: a fact that is only the glyph's word goes, and one that measures the glyph's state keeps its
 * duration (`finished in 1m 33s` beside `✓` reads `1m 33s`). A combined counter such as `finished · ready to apply` keeps its other facts; an alternative left
 * with none is dropped. Facts that describe the subject's state (`subjectState`) are not the glyph's and all stay.
 */
function withoutGlyphWords(values: readonly string[] | undefined, input: CompactRowInput): readonly string[] | undefined {
  if (values === undefined || input.summary.subjectState === true) return values;
  const meaning = compactGlyphMeaning(rowGlyphStatus(input), input.summary.messageIcon, compactHold(input.summary));
  if (meaning === undefined) return values;
  const own = (fact: string): string[] => {
    const kept = Chrome.withoutStatusGlyphWords(compactSingleLine(fact), meaning);
    return kept === undefined ? [] : [kept];
  };
  const reduced = (value: string) => Arr.join(Arr.flatMap(Str.split(value, FACT_SEPARATOR), own), FACT_SEPARATOR);
  return Arr.dedupe(Arr.filter(Arr.map(values, reduced), (value) => Str.isNonEmpty(Str.trim(value))));
}

/**
 * The row's parts beside its subject: counter alternatives, widest first, then metadata. A fact that only restates the row's status glyph is left out,
 * whichever producer supplied it.
 */
function compactRowParts(input: CompactRowInput, theme: Theme) {
  const { summary } = input;
  const duration = compactRowDuration(input);
  const timing = duration ? theme.fg((input.elapsedMs ?? 0) >= 30_000 ? "syntaxFunction" : "dim", duration) : undefined;
  const own = (values: readonly string[] | undefined) => withoutGlyphWords(values, input);
  return {
    counters: input.issueLabel ? [input.issueLabel] : mutedParts(theme, own(summary.counters), true),
    optional: [...mutedParts(theme, own(summary.metadata)), summary.showTiming ? undefined : timing],
    timing: summary.showTiming ? timing : undefined,
  };
}

export function layoutCompactRow(input: CompactRowInput, theme: Theme, width: number, subjectMinimum = SUBJECT_MINIMUM): CompactRowLayout {
  if (width <= 0) return { row: "", issueShown: false, subjectComplete: false, fact: undefined, identityComplete: false };
  const { counters, optional, timing } = compactRowParts(input, theme);
  const { row, counter, fact, subjectComplete, identityComplete } = layoutCompactHeader(
    compactRowPrefix(input, theme),
    compactRowSubject(input.summary, input.expanded),
    counters,
    optional,
    width,
    COMPACT_SEPARATOR(theme),
    timing,
    input.summary.pathSubject ? "path" : "prose",
    subjectMinimum,
    input.expanded ? [] : Arr.map(input.summary.subjectAlternatives ?? [], compactSingleLine),
    (shown) => paintSubject(input, theme, shown),
  );
  return {
    row,
    issueShown: input.issueLabel !== undefined && counter === input.issueLabel,
    // A collapsed row's short subject is never the whole one, as a preview heading's isn't.
    subjectComplete: subjectComplete && (input.expanded === true || showsWholeSubject(input.summary)),
    counter,
    fact,
    identityComplete,
  };
}

/**
 * A collapsed compact row with its expansion tag flush right, a bare `▸`, laid out so the subject is shortened for the tag rather than overlapped by it.
 * Undefined `label` draws no tag, nor does a label that reveals only a subject the row shows whole (`expandsSubjectOnly`).
 */
export function layoutTaggedCompactRow(input: CompactRowInput, theme: Theme, width: number, label: string | undefined): CompactRowLayout {
  if (input.summary.expandsSubjectOnly === true && showsWholeSubject(input.summary)) {
    const untagged = layoutCompactRow(input, theme, width);
    if (untagged.subjectComplete) return untagged;
  }
  return layoutTaggedHeading(label, theme, width, (room, subjectMinimum) => layoutCompactRow(input, theme, room, subjectMinimum));
}

/** An expanded compact heading's rows, whether they show the whole subject, and its counter. */
export interface ExpandedCompactHeading {
  readonly rows: string[];
  readonly subjectComplete: boolean;
  readonly counter?: string | undefined;
}

/**
 * An expanded compact heading: the whole subject, then the counter alternative its collapsed row shows at `collapsedWidth` beside its `collapsedExpandLabel`
 * tag (the widest without one), else the first metadata, then the timing the collapsed row shows. A heading wider than the row wraps as a preview heading does,
 * so the subject is never cut mid-word and a counter that doesn't fit moves to a hanging continuation row; only a subject too long for three rows is shortened,
 * at a word boundary or in a path's middle.
 */
export function layoutExpandedCompactHeading(input: CompactRowInput, theme: Theme, width: number): ExpandedCompactHeading {
  if (width <= 0) return { rows: [], subjectComplete: false };
  const { counters, optional, timing } = compactRowParts(input, theme);
  const counter =
    input.collapsedWidth === undefined
      ? counters[0]
      : layoutTaggedCompactRow({ ...input, expanded: false, collapsedWidth: undefined }, theme, input.collapsedWidth, input.collapsedExpandLabel).counter;
  const extra = promotedFact(counters, optional);
  const subject = compactRowSubject(input.summary, true);
  const prefix = compactRowPrefix(input, theme);
  const parts = Arr.filter(
    [counter, extra, !counters.length || counter !== undefined ? timing : undefined],
    (part): part is string => Predicate.isString(part) && Str.isNonEmpty(part),
  );
  const wrapLine = input.summary.commandSubject ? wrapCommandLine : wrapPreviewHeading;
  const wrap = (shown: string) =>
    wrapLine(Arr.join([`${prefix}${shown ? ` ${paintSubject(input, theme, shown)}` : ""}`, ...parts], COMPACT_SEPARATOR(theme)), width);
  const whole = wrap(subject);
  if (input.nested || whole.length <= EXPANDED_HEADING_ROWS) return { rows: whole, subjectComplete: true, counter };
  // A subject longer than the rows allow is shortened at a word boundary, or a path in its
  // middle, never inside a word; the body then shows it whole.
  const kind = input.summary.pathSubject ? "path" : "prose";
  const cut = (room: number) => elideSubject(subject, room, kind, FACT_CUT_SLACK);
  let fits = 1;
  let over = visibleWidth(subject);
  while (over - fits > 1) {
    const room = Math.floor((fits + over) / 2);
    if (wrap(cut(room)).length <= EXPANDED_HEADING_ROWS) fits = room;
    else over = room;
  }
  return { rows: wrap(cut(fits)), subjectComplete: false, counter };
}

// An expanded compact heading wraps onto at most this many rows before its subject is shortened.
const EXPANDED_HEADING_ROWS = 3;

export function compactPlainText(text: string): string {
  return Fn.pipe(text, Str.replaceAll("\r\n", "\n"), escapeControlChars, Str.replaceAll("\t", "  "));
}
