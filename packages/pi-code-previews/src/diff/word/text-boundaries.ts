import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";

const NON_ASCII_TEXT_PATTERN = /\P{ASCII}/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
type GraphemeSegments = ReturnType<Intl.Segmenter["segment"]>;

/** Shared edges never overlap and must end at grapheme boundaries on both sides. */
export function commonEdges(before: string, after: string) {
  const min = Math.min(before.length, after.length);
  const scan = (suffix: boolean, limit: number) => {
    let count = 0;
    while (count < limit && (suffix ? before[before.length - 1 - count] === after[after.length - 1 - count] : before[count] === after[count])) count++;
    if (!count || (!needsBoundarySafeOffsets(before) && !needsBoundarySafeOffsets(after))) return count;
    const left = graphemeSegmenter.segment(before);
    const right = graphemeSegmenter.segment(after);
    const safe = (segments: GraphemeSegments, length: number) =>
      suffix ? length - graphemeEndAtOrAfter(segments, length - count, length) : graphemeStartAtOrBefore(segments, count, length);
    while (count > 0) {
      const next = Math.min(safe(left, before.length), safe(right, after.length));
      if (next === count) break;
      count = next;
    }
    return count;
  };
  const prefix = scan(false, min);
  return { prefix, suffix: scan(true, min - prefix) };
}

export function needsBoundarySafeOffsets(text: string): boolean {
  return NON_ASCII_TEXT_PATTERN.test(text) || Fn.pipe(text, Str.includes("\r\n"));
}

export function rangesAtGraphemeBoundaries(text: string, ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length === 0 || !needsBoundarySafeOffsets(text)) return ranges;

  const segmentedText = graphemeSegmenter.segment(text);
  return Arr.map(ranges, ([start, end]) => [graphemeStartAtOrBefore(segmentedText, start, text.length), graphemeEndAtOrAfter(segmentedText, end, text.length)]);
}

function graphemeStartAtOrBefore(segments: GraphemeSegments, offset: number, textLength: number): number {
  if (offset <= 0) return 0;
  if (offset >= textLength) return textLength;
  return segments.containing(offset)?.index ?? offset;
}

function graphemeEndAtOrAfter(segments: GraphemeSegments, offset: number, textLength: number): number {
  if (offset <= 0) return 0;
  if (offset >= textLength) return textLength;
  const segment = segments.containing(offset - 1);
  return segment ? segment.index + segment.segment.length : offset;
}
