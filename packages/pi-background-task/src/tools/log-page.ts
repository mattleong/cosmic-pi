import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { codeUnitAt, indexOfFrom } from "pi-cosmic-core/text-scan";
import { utf8ByteLength, utf8Prefix, utf8Suffix } from "pi-cosmic-core/text";
import { BACKGROUND_LOG_BOUNDS as LOG_BOUNDS } from "../task/bounds.ts";
import { skippedWithin } from "../task/log-buffer.ts";
import { lastLines, logOutput } from "../task/log-text.ts";
import { redactedLogOutput } from "../task/redaction.ts";
import type {
  BackgroundLogEvent,
  BackgroundLogSlice,
  BackgroundOutputSkip,
} from "../task/model.ts";

/** The label every stderr line carries in combined output. */
export const STDERR_LABEL = "[stderr] ";
const NEWLINE = 0x0a;

// Bound once: Pi's loader routes each call through an imported binding via an interop proxy,
// which dominates the per-line scans below.
const indexAt = indexOfFrom;

const newlineCount = (text: string): number => {
  let count = 0;
  for (let index = indexAt(text, "\n", 0); index >= 0; index = indexAt(text, "\n", index + 1))
    count += 1;
  return count;
};

/** Combined output for tool results, with every stderr line labeled. */
export const combinedLogOutput = (events: ReadonlyArray<BackgroundLogEvent>): string =>
  logOutput(events, STDERR_LABEL);

// What one event can add to combined output, whatever precedes it.
const renderedCost = (event: BackgroundLogEvent) => {
  const { text } = event;
  if (!text) return { bytes: 0, lines: 0 };
  const breaks = newlineCount(text);
  const labels = event.stream === "stderr" ? (breaks + 1) * STDERR_LABEL.length : 0;
  return { bytes: utf8ByteLength(text) + labels + 1, lines: breaks + 1 };
};

const firstLines = (text: string, lines: number): string => {
  let end = -1;
  for (let count = 0; count < lines; count += 1) {
    end = indexAt(text, "\n", end + 1);
    if (end < 0) return text;
  }
  return Fn.pipe(text, Str.slice(0, end + 1));
};

/**
 * The end of `text` within `maxBytes`, starting at a line start unless the last line alone is too
 * large, when its end is kept instead.
 */
const lineAlignedSuffix = (text: string, maxBytes: number): string => {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const suffix = utf8Suffix(text, maxBytes);
  const cut = text.length - suffix.length;
  if (cut === 0 || codeUnitAt(text, cut - 1) === NEWLINE) return suffix;
  const newline = indexAt(suffix, "\n", 0);
  return newline < 0 || newline === suffix.length - 1
    ? suffix
    : Fn.pipe(suffix, Str.slice(newline + 1));
};

export interface LogPageBudget {
  readonly maxBytes: number;
  readonly maxLines: number;
}

/** Retained output a page leaves out, and the afterCursor that reads it. */
export interface LogPageOmission {
  readonly omitted: "earlier" | "later";
  readonly omittedBytes: number;
  readonly resumeAfterCursor: number;
  /** Part of one event too large for the whole page; no cursor reads it. */
  readonly cutBytes?: number;
}

export interface LogPage {
  readonly output: string;
  /** The afterCursor that continues after this output. */
  readonly nextCursor: number;
  /** A single event larger than the whole budget; this part of it cannot be shown. */
  readonly cut?: { readonly cursor: number; readonly bytes: number };
  /** Discarded output this page asked for: before or between the events it includes. */
  readonly skipped?: BackgroundOutputSkip;
  /**
   * The retained output this page leaves out. A forward page leaves out later events that did not
   * fit; a tail page leaves out all retained output before it, whether its line limit or its size
   * bound excluded that output. Text and structured results report it the same way.
   */
  readonly omission?: LogPageOmission;
}

const storedBytes = (events: ReadonlyArray<BackgroundLogSlice["events"][number]>): number =>
  Arr.reduce(events, 0, (sum, event) => sum + event.bytes);

const fits = (text: string, budget: LogPageBudget) =>
  utf8ByteLength(text) <= budget.maxBytes && newlineCount(text) < budget.maxLines;

/**
 * Selects whole events that fit `budget`. Forward reads keep the oldest events and continue at
 * the last one included; tail reads keep the newest. Only an event that alone exceeds the budget
 * is shortened, and the page reports what was cut.
 */
export function pageLogSlice(
  slice: BackgroundLogSlice,
  direction: "forward" | "tail",
  budget: LogPageBudget,
): LogPage {
  const ordered = direction === "forward" ? slice.events : Arr.reverse(slice.events);
  let bytes = 0;
  let lines = 1;
  let count = 0;
  for (const event of ordered) {
    const cost = renderedCost(event);
    if (count > 0 && (bytes + cost.bytes > budget.maxBytes || lines + cost.lines > budget.maxLines))
      break;
    bytes += cost.bytes;
    lines += cost.lines;
    count += 1;
  }
  const from = direction === "forward" ? 0 : slice.events.length - count;
  const included = slice.events.slice(from, from + count);
  const skipped = skippedWithin(slice, from, from + count);
  const last = included.at(-1);
  const clipped = count < slice.events.length;
  const whole = combinedLogOutput(included);
  const single = included.length === 1 ? included[0] : undefined;
  const output =
    single && !fits(whole, budget)
      ? direction === "forward"
        ? utf8Prefix(firstLines(whole, Math.max(0, budget.maxLines - 1)), budget.maxBytes)
        : utf8Suffix(lastLines(whole, Math.max(0, budget.maxLines - 1)), budget.maxBytes)
      : whole;
  const forward = direction === "forward";
  const nextCursor = forward && clipped && last ? last.cursor : slice.nextCursor;
  const cut =
    single && output !== whole
      ? { cursor: single.cursor, bytes: utf8ByteLength(whole) - utf8ByteLength(output) }
      : undefined;
  const omittedBytes = forward
    ? storedBytes(slice.events.slice(count))
    : Math.max(0, slice.retainedBytes - storedBytes(included));
  const omits = (forward ? clipped : omittedBytes > 0) || cut !== undefined;
  return {
    output,
    nextCursor,
    ...(cut && { cut }),
    ...(skipped && { skipped }),
    ...(omits && {
      omission: {
        omitted: forward ? "later" : "earlier",
        omittedBytes,
        resumeAfterCursor: forward ? nextCursor : slice.earliestAvailableCursor,
        ...(cut && { cutBytes: cut.bytes }),
      },
    }),
  };
}

/**
 * The newest output of a tail slice as readers see it, within the lines and bytes a wait result or
 * an exit notice repeats. Unlike a page, it keeps whole lines rather than whole events, so one large
 * event never crowds out the lines around it.
 */
const boundedRecentOutput = (text: string): string =>
  lineAlignedSuffix(lastLines(text, LOG_BOUNDS.recentOutputLines), LOG_BOUNDS.recentOutputBytes);

export const recentOutput = (slice: BackgroundLogSlice): string =>
  boundedRecentOutput(combinedLogOutput(slice.events));

/** Notices, unlike explicit waits and log reads, must redact before taking the byte suffix. */
export const recentNoticeOutput = (slice: BackgroundLogSlice): string =>
  boundedRecentOutput(redactedLogOutput(slice.events, STDERR_LABEL));
