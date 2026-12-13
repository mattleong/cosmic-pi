import { matchSgrSequence } from "../../src/shared/terminal-text";
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";

type RenderedWordEmphasis = { content: string; ranges: Array<[start: number, end: number]> };

// The unwrapped diff has inline emphasis but no full-row background yet.
const WORD_EMPHASIS_OPEN = "\x1b[48;2;";
const WORD_EMPHASIS_CLOSE = "\x1b[49m";

export function parseRenderedWordEmphasis(line: string): RenderedWordEmphasis {
  const code = Option.match(Fn.pipe(line, Str.indexOf("│ ")), { onNone: () => line, onSome: (pipe) => Fn.pipe(line, Str.slice(pipe + "│ ".length)) });
  const ranges: Array<[number, number]> = [];
  let content = "";
  let rangeStart: number | undefined;

  for (let index = 0; index < code.length; ) {
    if (code[index] === "\x1b") {
      const sequence = matchSgrSequence(code, index);
      if (sequence) {
        if (Fn.pipe(sequence, Str.startsWith(WORD_EMPHASIS_OPEN)) && rangeStart === undefined) rangeStart = content.length;
        else if (sequence === WORD_EMPHASIS_CLOSE && rangeStart !== undefined) {
          ranges.push([rangeStart, content.length]);
          rangeStart = undefined;
        }
        index += sequence.length;
        continue;
      }
    }
    content += Option.getOrElse(Str.charAt(code, index), () => "");
    index++;
  }
  if (rangeStart !== undefined) throw new Error(`Unterminated word emphasis in ${JSON.stringify(line)}`);
  return { content, ranges };
}

export function renderedWordEmphasisSpans(line: string): string[] {
  const rendered = parseRenderedWordEmphasis(line);
  return Arr.map(rendered.ranges, ([start, end]) => Fn.pipe(rendered.content, Str.slice(start, end)));
}
