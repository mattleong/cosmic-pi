import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { lastDraw } from "./last-draw";
import { Container, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { clipToWidth, wrapWords } from "pi-cosmic-ui/manager";
import { matchSgrSequence } from "../shared/terminal-text";
import { wrapCommandLine } from "./heading-wrap";
import { cachedComponent } from "pi-cosmic-ui/tool";
import { fallbackArguments } from "../tools/data/args";
import { type HostValue } from "../shared/untrusted-value";

/**
 * The label an unlabeled section takes while a message shell draws a delivered message's body beneath a heading whose wrapped rows hang at the body's column.
 * Drawing is synchronous, so it applies only inside {@link drawWithBodyLabel}, and never to a section nested in another.
 */
let bodyLabel: string | undefined;

export function drawWithBodyLabel<A>(label: string | undefined, draw: () => A): A {
  const outer = bodyLabel;
  bodyLabel = label;
  try {
    return draw();
  } finally {
    bodyLabel = outer;
  }
}

export function expandedSection(theme: Pick<Theme, "fg">, label: string | undefined, ...children: Component[]): Component {
  return section(theme, label, true, children);
}

/** A section that never takes a body label, such as labeled fields. */
export function unlabeledSection(theme: Pick<Theme, "fg">, ...children: Component[]): Component {
  return section(theme, undefined, false, children);
}

function section(theme: Pick<Theme, "fg">, label: string | undefined, takesBodyLabel: boolean, children: readonly Component[]): Component {
  // Children that cache their rows return the same arrays, so unchanged content is not re-indented.
  const cache = lastDraw((width: number, shown: string | undefined, indent: number, ...parts: readonly (readonly string[])[]) => {
    if (Arr.every(parts, (lines) => lines.length === 0)) return [];
    const heading = shown ? [clipToWidth(`  ${theme.fg(shown === "Details" ? "muted" : "syntaxVariable", shown)}`, width, "")] : [];
    const pad = Fn.pipe(" ", Str.repeat(indent));
    return heading.concat(Arr.flatMap(parts, (lines) => Arr.map(lines, (line) => (line === "" ? "" : pad + line))));
  });
  return {
    render(width) {
      if (width <= 0) return [];
      const shown = label ?? (takesBodyLabel ? bodyLabel : undefined);
      const indent = Math.min(shown ? 4 : 2, Math.max(0, width - 2));
      const parts = drawWithBodyLabel(undefined, () => Arr.map(children, (child) => child.render(width - indent)));
      return cache.render(width, shown, indent, ...parts);
    },
    invalidate() {
      cache.invalidate();
      for (const child of children) child.invalidate?.();
    },
  };
}

/** Hang continuations relative to the line's own indentation, even when a theme styled its leading spaces. */
export function wrapExpandedLine(line: string, width: number, verbatim = false): string[] {
  const text = Fn.pipe(line, Str.replaceAll("\t", "  "));
  if (visibleWidth(text) <= width) return [text];
  let start = 0;
  while (start < text.length) {
    const sequence = matchSgrSequence(text, start);
    if (!sequence) break;
    start += sequence.length;
  }
  const rest = Fn.pipe(text, Str.slice(start));
  const indent = /^ +/u.exec(rest)?.[0] ?? "";
  // If the indent takes over half the row, wrap it as part of the input instead of repeating it.
  if (indent.length * 2 > width) return wrapCommandLine(text, width);
  const content = Fn.pipe(text, Str.slice(0, start)) + Fn.pipe(rest, Str.slice(indent.length));
  const room = width - indent.length;
  if (verbatim) return Arr.map(wrapCommandLine(content, room), (row) => indent + row);
  const hang = room > 8 ? "  " : "";
  const [first = "", ...more] = wrapWords(content, room, Math.max(1, room - hang.length));
  return [indent + first, ...Arr.map(more, (row) => indent + hang + row)];
}

/** Styled output, preserving whitespace and styling across wrapped rows. */
export function expandedLines(lines: readonly string[]): Component {
  return cachedComponent((width) => Arr.flatMap(lines, (line) => wrapExpandedLine(line, width, true)));
}

type ArgumentTone = "toolOutput" | "muted";

/** Formatted argument lines, such as pretty-printed JSON, each wrapped beneath its own indent, after any lead rows such as a fallback call's title. */
export function argumentLines(theme: Pick<Theme, "fg">, lines: readonly string[], tone?: ArgumentTone, lead: readonly string[] = []): Component {
  return cachedComponent((width) => [
    ...Arr.flatMap(lead, (row) => wrapTextWithAnsi(row, width)),
    ...Arr.flatMap(lines, (line) => Arr.map(wrapExpandedLine(line, width), (row) => (tone === undefined ? row : theme.fg(tone, row)))),
  ]);
}

export function expandedArguments(theme: Theme, args: HostValue | undefined): Component {
  const lines = fallbackArguments(args);
  if (lines.length === 0) return new Container();
  return expandedSection(theme, "Arguments", argumentLines(theme, lines, "toolOutput"));
}
