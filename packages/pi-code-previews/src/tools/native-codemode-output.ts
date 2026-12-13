import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { escapeControlChars } from "../shared/terminal-text";

import { structuredOutput } from "./structured-output";

const SCRIPT_ERROR = "Script error:\n";
const TEXT_MARKER = /^==> text (\d+)\/(\d+) <==$/u;
const CONSOLE_OPEN = "<console_output>";
const CONSOLE_CLOSE = "</console_output>";

export interface ScriptOutputParts {
  readonly output: string;
  readonly scriptError?: string;
}

/** Guest output and Pi's `Script error:` trailer, which Pi appends after all script output. */
export function splitScriptError(text: string): ScriptOutputParts {
  const lineStart = Fn.pipe(text, Str.lastIndexOf(`\n${SCRIPT_ERROR}`));
  if (Option.isSome(lineStart))
    return { output: Fn.pipe(text, Str.slice(0, lineStart.value)), scriptError: Fn.pipe(text, Str.slice(lineStart.value + 1 + SCRIPT_ERROR.length)) };
  if (Fn.pipe(text, Str.startsWith(SCRIPT_ERROR))) return { output: "", scriptError: Fn.pipe(text, Str.slice(SCRIPT_ERROR.length)) };
  return { output: text };
}

const ERROR_PREFIX = /^[A-Za-z]*Error: /u;

/**
 * The script error without its first line when that line only restates a failed call's error, which the call already shows. Stack frames and Pi's call summary
 * remain.
 */
export function withoutRestatedError(scriptError: string, callErrors: readonly string[]): string {
  const [first, ...rest] = Str.split(scriptError, "\n");
  const restated = Str.trim(Fn.pipe(first, Str.replace(ERROR_PREFIX, "")));
  return Arr.some(callErrors, (error) => Str.trim(Str.split(error, "\n")[0] ?? "") === restated) ? Arr.join(rest, "\n") : scriptError;
}

// Pi's closing summary of the calls made, which a complete Calls section already lists.
const CALL_SUMMARY = /^(?:Tool calls made before the failure \(they are not undone\): .*|No tool calls were made\.?)$/u;

export function withoutCallSummary(scriptError: string): string {
  return Arr.join(
    Arr.filter(Str.split(scriptError, "\n"), (line) => !CALL_SUMMARY.test(Str.trim(line))),
    "\n",
  );
}

function blockLines(lines: readonly string[], theme: Theme): string[] {
  const rows = structuredOutput(Arr.join(lines, "\n"), theme);
  if (rows) return rows;
  return Arr.map(lines, (line) => theme.fg("toolOutput", escapeControlChars(line)));
}

/**
 * Script output with Pi's `==> text N/M <==` and console markers as muted labels, and each text item that is a JSON object or array laid out readably instead
 * of as one escaped line.
 */
export function renderScriptOutput(text: string, theme: Theme): string {
  const rows: string[] = [];
  let block: string[] = [];
  const flush = () => {
    if (block.length) rows.push(...blockLines(block, theme));
    block = [];
  };
  for (const line of Str.split(text, "\n")) {
    const marker = TEXT_MARKER.exec(line);
    if (marker || line === CONSOLE_OPEN || line === CONSOLE_CLOSE) {
      flush();
      if (line !== CONSOLE_CLOSE) rows.push(theme.fg("muted", marker ? `${marker[1] ?? ""}/${marker[2] ?? ""}` : "Console"));
      continue;
    }
    block.push(line);
  }
  flush();
  return Arr.join(rows, "\n");
}
