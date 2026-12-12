import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { codeUnitAt, indexOfFrom, lastIndexOfFrom } from "pi-cosmic-core/text-scan";
import { isHighSurrogate, isLowSurrogate, utf8ByteLength, utf8Suffix } from "pi-cosmic-core/text";
import { BACKGROUND_LOG_BOUNDS as LOG_BOUNDS } from "./bounds.ts";
import type { BackgroundLogEvent, BackgroundLogSlice, BackgroundLogStream, BackgroundOutputSkip, BackgroundTaskState } from "./model.ts";

const COMPACTION_MIN_DEAD_EVENTS = 32;
// Evicted cursors whose discard totals are kept, so a read from one of them reports exactly how
// much output it missed; a read from an older cursor gets a lower bound. The ledger starts small
// and doubles as evictions accumulate; a finished task keeps fewer, since its output is complete.
const EMPTY_LEDGER = new Float64Array(0);
const LEDGER_INITIAL_CURSORS = 64;
const LEDGER_MAX_CURSORS = 4_096;
const LEDGER_FINISHED_CURSORS = 256;

// Bound once: Pi's loader routes each call through an imported binding via an interop proxy,
// which dominates the per-character and per-line scans below.
const codeAt = codeUnitAt;
const lastIndexAt = lastIndexOfFrom;
const highSurrogate = isHighSurrogate;
const lowSurrogate = isLowSurrogate;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/**
 * A copy of `text` decoded from its own bytes, sharing no storage with the string it was cut from. A substring may keep its whole source alive, so a small
 * retained event would otherwise hold an entire large write in memory, outside the byte budget.
 */
export const ownedText = (text: string): string => utf8Decoder.decode(utf8Encoder.encode(text));

/**
 * Where the stored event starting at `start` ends: within the byte and line bounds, at a line break when one falls in the second half, and never inside a
 * surrogate pair.
 */
const eventEnd = (text: string, start: number): number => {
  let bytes = 0;
  let lines = 0;
  let lineBreak = -1;
  let index = start;
  while (index < text.length) {
    const code = codeAt(text, index);
    const pair = highSurrogate(code) && lowSurrogate(codeAt(text, index + 1));
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : pair ? 4 : 3;
    if (bytes + size > LOG_BOUNDS.maxEventBytes && index > start) break;
    bytes += size;
    index += pair ? 2 : 1;
    if (code === 0x0a) {
      lineBreak = index;
      lines += 1;
      if (lines >= LOG_BOUNDS.maxEventLines) return index;
    }
  }
  if (index >= text.length) return text.length;
  return lineBreak > start + (index - start) / 2 ? lineBreak : index;
};

/** Splits normalized output into the bounded pieces stored as separate events. */
export const splitLogText = (text: string): string[] => {
  const pieces: string[] = [];
  for (let start = 0; start < text.length; ) {
    const end = eventEnd(text, start);
    pieces.push(Fn.pipe(text, Str.slice(start, end)));
    start = end;
  }
  return pieces;
};

/** The events holding a read's newest lines; see `LogBuffer.tail`. */
type LogTail = Readonly<{ events: BackgroundLogEvent[]; fromOldest: boolean }>;

export class LogBuffer {
  private snapshot: ReadonlyArray<BackgroundLogEvent> | undefined;
  // Evicted slots are cleared at once so their text is released; compaction only reclaims slots.
  private store: Array<BackgroundLogEvent | undefined> = [];
  private start = 0;
  // Lost output that the next stored event follows.
  private pendingDroppedBytes = 0;
  // Output discarded up to and including the newest evicted event: everything before the oldest
  // retained event apart from the gap just before it.
  private discardedThroughEarliest = 0;
  // Cursors start at 1 and are evicted in sequence, so the ring always ends at earliestCursor.
  // No entries until the first eviction; each holds discardedThroughEarliest at that cursor.
  private ledger = EMPTY_LEDGER;
  private ledgerLimit = LEDGER_MAX_CURSORS;
  // A display slice may begin anywhere, including after eviction or a gap in either stream.
  private readonly startsLine: Record<BackgroundLogStream, boolean> = { stdout: true, stderr: true };
  bytes = 0;
  /** Output discarded over the task's life, including routine eviction of old output. */
  droppedBytes = 0;
  nextCursor = 1;

  get size(): number {
    return this.store.length - this.start;
  }

  /** Retained text plus a fixed per-event overhead, so floods of tiny writes stay bounded. */
  get chargedBytes(): number {
    return this.bytes + this.size * LOG_BOUNDS.eventOverheadBytes;
  }

  get latestCursor(): number {
    return this.nextCursor - 1;
  }

  /** The afterCursor value that reads from the oldest retained event. */
  get earliestCursor(): number {
    return (this.oldestEvent?.cursor ?? this.nextCursor) - 1;
  }

  get events(): ReadonlyArray<BackgroundLogEvent> {
    return (this.snapshot ??= Object.freeze(this.range(this.start)));
  }

  get oldestEvent(): BackgroundLogEvent | undefined {
    return this.store[this.start];
  }

  /** Stores normalized text as bounded events, keeping the newest that fit `maxBytes`. */
  append(stream: BackgroundLogStream, text: string, timestamp: number, maxBytes: number): LogBuffer {
    if (!text) return this;
    const pieces = splitLogText(text);
    let first = pieces.length;
    let remaining = maxBytes;
    while (first > 0) {
      remaining -= utf8ByteLength(pieces[first - 1] ?? "") + LOG_BOUNDS.eventOverheadBytes;
      if (remaining < 0) break;
      first -= 1;
    }
    if (first === pieces.length) {
      // Only a budget smaller than one event reaches this: keep what fits of the newest piece.
      const newest = pieces.pop() ?? "";
      const kept = utf8Suffix(newest, maxBytes - LOG_BOUNDS.eventOverheadBytes);
      this.addDropped(utf8ByteLength(newest) - utf8ByteLength(kept));
      pieces.push(kept);
      first -= 1;
    }
    for (const [index, piece] of pieces.entries()) {
      if (index < first) this.addDropped(utf8ByteLength(piece));
      else if (piece) this.storeEvent(stream, piece, timestamp);
    }
    this.evictOver(maxBytes);
    return this;
  }

  private storeEvent(stream: BackgroundLogStream, text: string, timestamp: number): void {
    this.snapshot = undefined;
    const bytes = utf8ByteLength(text);
    this.store.push(
      Object.freeze({
        cursor: this.nextCursor,
        stream,
        text: ownedText(text),
        timestamp,
        bytes,
        ...(text && this.startsLine[stream] && this.nextCursor > 1 && { startsLine: true as const }),
        ...(this.pendingDroppedBytes > 0 && { droppedBefore: this.pendingDroppedBytes }),
      }),
    );
    if (text) this.startsLine[stream] = Fn.pipe(text, Str.endsWith("\n"));
    this.pendingDroppedBytes = 0;
    this.bytes += bytes;
    this.nextCursor += 1;
  }

  /**
   * Ends the task's output. Output lost after the newest event becomes a textless event with a cursor of its own, so the read that reaches it reports the loss
   * and the next read starts past it. The ledger then keeps fewer cursors, which bounds what retained finished tasks hold.
   */
  finish(timestamp: number, maxBytes: number): LogBuffer {
    this.ledgerLimit = LEDGER_FINISHED_CURSORS;
    if (this.ledger.length > this.ledgerLimit) this.resizeLedger(this.ledgerLimit);
    if (this.pendingDroppedBytes <= 0) return this;
    this.storeEvent(this.store.at(-1)?.stream ?? "stdout", "", timestamp);
    this.evictOver(maxBytes);
    return this;
  }

  /** Applies a new retention limit without invalidating existing output cursors. */
  evictOver(maxBytes: number): boolean {
    const before = this.chargedBytes;
    while (this.chargedBytes > maxBytes && this.oldestEvent) this.dropOldest();
    return this.chargedBytes !== before;
  }

  /** Counts output lost before reaching the buffer; the next stored event follows a gap. */
  addDropped(droppedBytes: number): LogBuffer {
    if (droppedBytes > 0) {
      this.droppedBytes += droppedBytes;
      this.pendingDroppedBytes += droppedBytes;
      // Lost output may have held either stream's text.
      this.startsLine.stdout = this.startsLine.stderr = false;
    }
    return this;
  }

  private resizeLedger(capacity: number): void {
    const totals = new Float64Array(capacity);
    const last = this.earliestCursor;
    const first = Math.max(1, last - Math.min(capacity, this.ledger.length) + 1);
    for (let cursor = first; cursor <= last; cursor += 1) totals[cursor % capacity] = this.ledger[cursor % this.ledger.length] ?? 0;
    this.ledger = totals;
  }

  dropOldest(): LogBuffer {
    const first = this.oldestEvent;
    if (!first) return this;
    if (first.cursor > this.ledger.length && this.ledger.length < this.ledgerLimit)
      this.resizeLedger(Math.min(this.ledgerLimit, this.ledger.length * 2 || LEDGER_INITIAL_CURSORS));
    this.snapshot = undefined;
    this.store[this.start] = undefined;
    this.start += 1;
    this.bytes -= first.bytes;
    this.droppedBytes += first.bytes;
    this.discardedThroughEarliest += (first.droppedBefore ?? 0) + first.bytes;
    this.ledger[first.cursor % this.ledger.length] = this.discardedThroughEarliest;
    if (this.start > COMPACTION_MIN_DEAD_EVENTS && this.start * 2 > this.store.length) {
      this.store = this.store.slice(this.start);
      this.start = 0;
    }
    return this;
  }

  /**
   * Output discarded after `cursor` and before the oldest retained event, which is none unless eviction has passed `cursor`. Every cursor up to the earliest
   * was evicted, so the ledger holds the newest of them; an older cursor gets a lower bound.
   */
  discardedSince(cursor: number): BackgroundOutputSkip | undefined {
    if (cursor >= this.earliestCursor) return undefined;
    const oldest = Math.max(1, this.earliestCursor - this.ledger.length + 1);
    const exact = cursor <= 0 ? 0 : cursor < oldest ? undefined : this.ledger[cursor % this.ledger.length];
    const before = exact ?? this.ledger[oldest % this.ledger.length] ?? 0;
    const bytes = this.discardedThroughEarliest - before;
    if (bytes <= 0) return undefined;
    return exact === undefined ? { bytes, atLeast: true } : { bytes };
  }

  /** Retained events after `cursor`, without copying older events. */
  eventsAfter(cursor: number): BackgroundLogEvent[] {
    return this.range(this.indexAfter(cursor));
  }

  /**
   * Whether each stream's output up to `cursor` ends at a line break, so its next output starts a line. A stream whose earlier output is no longer retained
   * counts as not ending one.
   */
  linesEndedAt(cursor: number): Record<BackgroundLogStream, boolean> {
    const ended: Partial<Record<BackgroundLogStream, boolean>> = {};
    for (let index = this.indexAfter(cursor) - 1; index >= this.start; index -= 1) {
      const event = this.store[index];
      if (!event || ended[event.stream] !== undefined) continue;
      ended[event.stream] = Fn.pipe(event.text, Str.endsWith("\n"));
      if (ended.stdout !== undefined && ended.stderr !== undefined) break;
    }
    // With nothing evicted, a stream without earlier output starts a line.
    const complete = this.earliestCursor === 0;
    return { stdout: ended.stdout ?? complete, stderr: ended.stderr ?? complete };
  }

  private indexAfter(cursor: number): number {
    // Retained cursors are consecutive. Like a search for the first cursor greater than the
    // supplied one, this treats a fractional cursor as the integer just before it.
    if (!(cursor < this.latestCursor)) return this.store.length;
    return this.start + Math.max(0, Math.floor(cursor) - this.earliestCursor);
  }

  /**
   * The events holding the last `lineLimit` logical lines, trimming the first at a line start. `fromOldest` means the lines reach back past the oldest retained
   * event's start, so output discarded before it may have held some of them. A textless event that ends the output, for output lost at the end, is returned
   * with the lines before it.
   */
  tail(lineLimit: number): LogTail {
    if (lineLimit <= 0) return { events: [], fromOldest: false };
    let newest = this.store.length - 1;
    while (newest > this.start && this.store[newest]?.text === "") newest -= 1;
    let linesLeft = lineLimit;
    for (let index = newest; index >= this.start; index -= 1) {
      const event = this.store[index];
      const text = event?.text ?? "";
      // A final newline ends the last line rather than starting an empty one.
      let end = index === newest && Fn.pipe(text, Str.endsWith("\n")) ? text.length - 1 : text.length;
      while (end > 0) {
        const newline = lastIndexAt(text, "\n", end - 1);
        if (newline < 0) break;
        end = newline;
        linesLeft -= 1;
        if (linesLeft === 0 && event) return { events: this.trimmedFrom(index, event, newline + 1), fromOldest: false };
      }
    }
    // The oldest retained line completes the request when nothing before it was cut off.
    const whole = linesLeft === 1 && this.oldestLineWhole();
    return { events: this.range(this.start), fromOldest: !whole };
  }

  /** Whether the oldest retained line holds all of its output: no gap precedes it, and each stream it holds had ended its evicted output with a line break. */
  private oldestLineWhole(): boolean {
    if (this.size === 0 || this.oldestEvent?.droppedBefore) return false;
    const seen: Record<BackgroundLogStream, boolean> = { stdout: false, stderr: false };
    for (let index = this.start; index < this.store.length; index += 1) {
      const event = this.store[index];
      if (!event) continue;
      if (!seen[event.stream] && event.cursor > 1 && !event.startsLine) return false;
      seen[event.stream] = true;
      if (indexOfFrom(event.text, "\n", 0) >= 0) return true;
    }
    return true;
  }

  /**
   * The events from `index`, the first cut to start at `offset`. A cut event starts after a line break inside it, so the gap before the whole event is not part
   * of the lines read.
   */
  private trimmedFrom(index: number, event: BackgroundLogEvent, offset: number): BackgroundLogEvent[] {
    const rest = this.range(index + 1);
    if (offset >= event.text.length) return rest;
    const text = Fn.pipe(event.text, Str.slice(offset));
    const { cursor, stream, timestamp } = event;
    const bytes = utf8ByteLength(text);
    return [Object.freeze({ cursor, stream, text, timestamp, bytes, startsLine: true as const }), ...rest];
  }

  private range(from: number): BackgroundLogEvent[] {
    const events: BackgroundLogEvent[] = [];
    for (let index = from; index < this.store.length; index += 1) {
      const event = this.store[index];
      if (event) events.push(event);
    }
    return events;
  }
}

/**
 * Reads after `afterCursor`, or else the last `tailLines` lines. The slice records the discarded output the read asked for: each event's gap and, in
 * `discardedBefore`, the output discarded after the cursor, or before lines that reach past the oldest retained event.
 */
export function readLogBuffer(
  id: string,
  buffer: LogBuffer,
  state: BackgroundTaskState,
  options: { readonly afterCursor?: number; readonly tailLines?: number },
): BackgroundLogSlice {
  const { afterCursor } = options;
  const { events, fromOldest } =
    afterCursor === undefined ? buffer.tail(options.tailLines ?? 200) : { events: buffer.eventsAfter(afterCursor), fromOldest: true };
  const discardedBefore = fromOldest ? buffer.discardedSince(afterCursor ?? 0) : undefined;
  return Object.freeze({
    id,
    events: Object.freeze(events),
    nextCursor: buffer.latestCursor,
    earliestAvailableCursor: buffer.earliestCursor,
    droppedBytes: buffer.droppedBytes,
    retainedBytes: buffer.bytes,
    ...(discardedBefore && { discardedBefore }),
    state,
  });
}

/**
 * The discarded output that the events `from` up to `to` of a slice skip: each one's gap, and the output discarded before the slice when they start with its
 * first event. Output lost after the newest event belongs to whatever follows it, so a chain of reads reports each gap once.
 */
export const skippedWithin = (
  slice: Pick<BackgroundLogSlice, "events" | "discardedBefore">,
  from = 0,
  to = slice.events.length,
): BackgroundOutputSkip | undefined => {
  const before = from === 0 ? slice.discardedBefore : undefined;
  let bytes = before?.bytes ?? 0;
  for (let index = from; index < to; index += 1) bytes += slice.events[index]?.droppedBefore ?? 0;
  if (bytes <= 0) return undefined;
  return before?.atLeast ? { bytes, atLeast: true } : { bytes };
};
