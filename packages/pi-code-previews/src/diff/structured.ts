import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { codeUnitAt, indexOfFrom } from "pi-cosmic-core/text-scan";
import { diffLines } from "diff";

// Bound once: Pi's loader routes each imported-helper call through an interop proxy.
const codeAt = codeUnitAt;
const indexFrom = indexOfFrom;

type DiffLine = { readonly text: string; readonly ending: "" | "\n" | "\r\n" };

const ENDING_SYMBOLS = { "": "", "\n": "␊", "\r\n": "␍␊" } as const;

const CONTEXT_LINES = 3;

export function createSimpleDiff(before: string, after: string): string {
  const changes = diffLines(before, after);
  const lastChange = Arr.findLastIndex(changes, (change) => change.added || change.removed);
  if (Option.isNone(lastChange)) return "";
  const lines: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  let firstChange: number | undefined;
  for (let i = 0; i < changes.length; ) {
    const change = changes[i];
    if (!change) break;
    if (!change.added && !change.removed) {
      const context = splitDiffLines(change.value);
      // Retain the three lines nearest each adjacent run of changes.
      const leading = firstChange !== undefined;
      const trailing = i < lastChange.value;
      for (const [offset, { text }] of context.entries()) {
        if ((leading && offset < CONTEXT_LINES) || (trailing && offset >= context.length - CONTEXT_LINES)) lines.push(` ${newLine + offset} ${text}`);
        else if (leading && trailing && offset === CONTEXT_LINES) lines.push("...");
      }
      oldLine += context.length;
      newLine += context.length;
      i++;
      continue;
    }
    firstChange ??= newLine;
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    let next = changes[i];
    while (next?.added || next?.removed) {
      const side = next.removed ? removed : added;
      for (const line of splitDiffLines(next.value)) side.push(line);
      next = changes[++i];
    }
    for (const [offset, line] of removed.entries()) lines.push(`-${oldLine++} ${displayText(line, added[offset])}`);
    for (const [offset, line] of added.entries()) lines.push(`+${newLine++} ${displayText(line, removed[offset])}`);
  }
  return firstChange !== undefined && lines.length ? `@@ ${firstChange} @@\n${Arr.join(lines, "\n")}` : "";
}

export function createSnippetDiff(before: string, after: string): string {
  const diff = createSimpleDiff(before, after);
  return Fn.pipe(diff, Str.slice(indexFrom(diff, "\n", 0) + 1));
}

function splitDiffLines(value: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let start = 0;
  while (start < value.length) {
    const newline = indexFrom(value, "\n", start);
    if (newline < 0) {
      lines.push({ text: Fn.pipe(value, Str.slice(start)), ending: "" });
      break;
    }
    const crlf = newline > start && codeAt(value, newline - 1) === 13;
    lines.push({ text: Fn.pipe(value, Str.slice(start, crlf ? newline - 1 : newline)), ending: crlf ? "\r\n" : "\n" });
    start = newline + 1;
  }
  return lines;
}

function displayText(line: DiffLine, counterpart: DiffLine | undefined): string {
  if (counterpart?.text !== line.text || counterpart.ending === line.ending) return line.text;
  return line.text + ENDING_SYMBOLS[line.ending];
}
