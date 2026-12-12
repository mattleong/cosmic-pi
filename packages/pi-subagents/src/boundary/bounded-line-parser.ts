import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
interface BoundedLineInput {
  on(event: "data", listener: (value: Buffer | string) => void): void;
  once(event: "end" | "close", listener: () => void): void;
  off(event: "data" | "end" | "close", listener: ((value: Buffer | string) => void) | (() => void)): void;
}

/** A line longer than the parser keeps, summarized by its ends so a reader can classify it. */
export type OversizedLine = Readonly<{ prefix: string; suffix: string; bytes: number }>;

interface BoundedLineParserOptions {
  readonly maxLineBytes: number;
  readonly maxQueuedBytes: number;
  readonly onLine: (line: string) => void;
  /** Receives oversized lines; the parser keeps parsing after them. */
  readonly onOversizedLine: (line: OversizedLine) => void;
  readonly onOverflow: () => void;
}

export const OVERSIZED_LINE_PREFIX_BYTES = 2 * 1024;
const OVERSIZED_LINE_SUFFIX_BYTES = 256;
const NEWLINE = 0x0a;

const withTail = (tail: Buffer, segment: Buffer): Buffer => {
  if (segment.length >= OVERSIZED_LINE_SUFFIX_BYTES) return Buffer.from(segment.subarray(segment.length - OVERSIZED_LINE_SUFFIX_BYTES));
  const kept = tail.subarray(Math.max(0, tail.length - OVERSIZED_LINE_SUFFIX_BYTES + segment.length));
  return Buffer.concat([kept, segment]);
};

const lineText = (bytes: Buffer): string => {
  const text = bytes.toString("utf8");
  return Fn.pipe(text, Str.endsWith("\r")) ? Fn.pipe(text, Str.slice(0, -1)) : text;
};

export function attachBoundedLineParser(stream: BoundedLineInput, options: BoundedLineParserOptions): () => void {
  const chunks: Buffer[] = [];
  let queuedBytes = 0;
  const line: Buffer[] = [];
  let lineBytes = 0;
  let skipped: { readonly prefix: Buffer; suffix: Buffer } | undefined;
  let draining = false;
  let overflowed = false;
  let finalized = false;
  let detached = false;

  const reset = () => {
    chunks.length = line.length = 0;
    queuedBytes = lineBytes = 0;
    skipped = undefined;
  };

  const append = (segment: Buffer) => {
    if (!segment.length) return;
    lineBytes += segment.length;
    if (skipped) {
      skipped.suffix = withTail(skipped.suffix, segment);
      return;
    }
    line.push(segment);
    if (lineBytes <= options.maxLineBytes) return;
    skipped = { prefix: Buffer.concat(line, Math.min(lineBytes, OVERSIZED_LINE_PREFIX_BYTES)), suffix: Arr.reduce(line, Buffer.alloc(0), withTail) };
    line.length = 0;
  };

  const finishLine = () => {
    if (!lineBytes) return;
    const bytes = lineBytes;
    lineBytes = 0;
    if (skipped) {
      const { prefix, suffix } = skipped;
      skipped = undefined;
      return options.onOversizedLine({ prefix: prefix.toString("utf8"), suffix: lineText(suffix), bytes });
    }
    const text = lineText(Buffer.concat(line, bytes));
    line.length = 0;
    if (text) options.onLine(text);
  };

  const consume = (chunk: Buffer) => {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(NEWLINE, start);
      append(chunk.subarray(start, end < 0 ? chunk.length : end));
      if (end < 0 || overflowed) return;
      finishLine();
      if (overflowed || detached) return;
      start = end + 1;
    }
  };

  const drain = () => {
    if (draining || overflowed || detached) return;
    draining = true;
    try {
      for (let chunk = chunks.shift(); chunk; chunk = chunks.shift()) {
        queuedBytes -= chunk.length;
        consume(chunk);
        if (overflowed || detached) return;
      }
      if (finalized) finishLine();
    } finally {
      draining = false;
    }
  };

  const onData = (value: Buffer | string) => {
    if (overflowed || finalized || detached) return;
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
    queuedBytes += chunk.length;
    if (queuedBytes > options.maxQueuedBytes) {
      overflowed = true;
      reset();
      return options.onOverflow();
    }
    chunks.push(chunk);
    drain();
  };

  const finalize = () => {
    if (finalized || detached) return;
    finalized = true;
    drain();
  };

  stream.on("data", onData);
  stream.once("end", finalize);
  stream.once("close", finalize);

  return () => {
    if (detached) return;
    detached = true;
    stream.off("data", onData);
    stream.off("end", finalize);
    stream.off("close", finalize);
    reset();
  };
}
