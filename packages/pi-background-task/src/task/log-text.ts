import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { indexOfFrom, lastIndexOfFrom } from "pi-cosmic-core/text-scan";
import type { BackgroundLogEvent, BackgroundLogStream } from "./model.ts";

// Bound once to avoid Pi's interop proxy on each line.
const indexAt = indexOfFrom;
const lastIndexAt = lastIndexOfFrom;

/** Join fragments in arrival order. Only the tool's combined output labels stderr. */
export function logOutput(
  events: ReadonlyArray<Pick<BackgroundLogEvent, "text" | "stream">>,
  stderrLabel = "",
): string {
  const chunks: string[] = [];
  let unfinished: BackgroundLogStream | undefined;
  for (const { stream, text } of events) {
    if (!text) continue;
    if (unfinished !== undefined && unfinished !== stream) chunks.push("\n");
    if (stream === "stderr" && stderrLabel) {
      for (let start = 0; start < text.length; ) {
        const newline = indexAt(text, "\n", start);
        const end = newline < 0 ? text.length : newline + 1;
        if (start > 0 || unfinished !== stream) chunks.push(stderrLabel);
        chunks.push(Fn.pipe(text, Str.slice(start, end)));
        start = end;
      }
    } else chunks.push(text);
    unfinished = Fn.pipe(text, Str.endsWith("\n")) ? undefined : stream;
  }
  return Arr.join(chunks, "");
}

/** Count the lines of combined output, including breaks inserted at stream changes. */
export const lastLines = (text: string, lines: number): string => {
  let start = Fn.pipe(text, Str.endsWith("\n")) ? text.length - 1 : text.length;
  for (let count = 0; count < lines; count += 1) {
    // A search from before the start would find a leading line break again.
    if (start <= 0) return text;
    start = lastIndexAt(text, "\n", start - 1);
    if (start < 0) return text;
  }
  return Fn.pipe(text, Str.slice(start + 1));
};
