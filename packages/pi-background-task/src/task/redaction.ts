import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import {
  sanitizeDiagnosticContent,
  sanitizeDiagnosticError,
  sanitizeTerminalLine,
  stripTerminalControls,
} from "pi-cosmic-core/security";
import { indexOfFrom, lastIndexOfFrom } from "pi-cosmic-core/text-scan";
import { BACKGROUND_TASK_FIELD_BOUNDS } from "./bounds.ts";
import { logOutput } from "./log-text.ts";
import type {
  BackgroundLogEvent,
  BackgroundLogStream,
  BackgroundTaskSnapshot,
  BackgroundTaskStatus,
} from "./model.ts";

export const displayCommand = (command: string): string =>
  sanitizeDiagnosticContent(stripTerminalControls(command), {
    maximumLength: BACKGROUND_TASK_FIELD_BOUNDS.maxCommandDisplayChars,
  });

interface Fragment {
  readonly stream: BackgroundLogStream;
  text: string;
}

/**
 * Redact each stream before inserting labels, stream breaks or display cuts. A line may span
 * writes interleaved with the other stream. Keep untouched fragments in arrival order, replacing
 * a sensitive line at its last fragment. Never expose a suffix whose prefix isn't available.
 */
export function redactedLogOutput(events: readonly BackgroundLogEvent[], stderrLabel = ""): string {
  const output: Fragment[] = [];
  const pending: Record<BackgroundLogStream, Fragment[]> = { stdout: [], stderr: [] };
  const cut = events[0]?.cursor !== 1;
  const partial = { stdout: cut, stderr: cut };
  const omitted = new Set<BackgroundLogStream>();

  const flush = (stream: BackgroundLogStream) => {
    const fragments = pending[stream];
    const last = fragments.at(-1);
    if (!last) return;
    const raw = Arr.join(
      Arr.map(fragments, (fragment) => fragment.text),
      "",
    );
    const text = sanitizeDiagnosticContent(raw, { maximumLength: Number.MAX_SAFE_INTEGER });
    if (text !== raw) {
      for (const fragment of fragments) fragment.text = "";
      last.text = text;
    }
    fragments.length = 0;
  };
  for (const event of events) {
    const { stream, text } = event;
    if (event.droppedBefore) {
      flush("stdout");
      flush("stderr");
      partial.stdout = partial.stderr = true;
      omitted.clear();
    }
    if (!text) continue;
    let start = 0;
    if (event.startsLine) partial[stream] = false;
    if (partial[stream]) {
      if (!omitted.has(stream)) output.push({ stream, text: "…\n" });
      omitted.add(stream);
      const newline = indexOfFrom(text, "\n", 0);
      if (newline < 0) continue;
      start = newline + 1;
      partial[stream] = false;
    }
    // A block of complete lines can be redacted together. Only the unfinished tail waits.
    const end = lastIndexOfFrom(text, "\n", text.length - 1) + 1;
    if (end > start) {
      const fragment = { stream, text: Fn.pipe(text, Str.slice(start, end)) };
      output.push(fragment);
      pending[stream].push(fragment);
      flush(stream);
    }
    if (end < text.length) {
      const fragment = { stream, text: Fn.pipe(text, Str.slice(end)) };
      output.push(fragment);
      pending[stream].push(fragment);
    }
  }
  flush("stdout");
  flush("stderr");
  // The shared recognizer also accepts whitespace (including a line break) after a key.
  return sanitizeDiagnosticContent(logOutput(output, stderrLabel), {
    maximumLength: Number.MAX_SAFE_INTEGER,
  });
}

/** One terminal-safe line with recognized credentials redacted, or absent when nothing is left. */
export const redactedLine = (value: string | undefined, maximum: number): string | undefined => {
  const line = value === undefined ? "" : sanitizeTerminalLine(value);
  return line ? sanitizeDiagnosticError(line, { maximumLength: maximum }) : undefined;
};

/**
 * The snapshot persisted details keep. It holds the same short, redacted cause that the text
 * shows, so rendering never depends on result text a tool_result hook may have rewritten.
 */
export const detailsSnapshot = ({
  failureCause,
  ...snapshot
}: BackgroundTaskStatus): BackgroundTaskSnapshot => {
  const cause = redactedLine(failureCause, BACKGROUND_TASK_FIELD_BOUNDS.maxErrorChars);
  return cause === undefined ? snapshot : { ...snapshot, failureCause: cause };
};
