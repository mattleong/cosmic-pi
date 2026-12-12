import * as Arr from "effect/Array";
import { commonEdges, needsBoundarySafeOffsets, rangesAtGraphemeBoundaries } from "./text-boundaries";
import { changedTokenGaps, type ChangedTokenGap } from "./token-alignment";
import { unorderedTokenSimilarity } from "./line-similarity";
import {
  identifierSimilarityParts,
  isIdentifierToken,
  isMeaningfulOperatorToken,
  isNumberToken,
  splitIdentifierToken,
  tokenAt,
  wordEmphasisTokenWeight,
  type WordEmphasisToken as Token,
} from "./tokens";
import { hasWordChangeRanges, type TextRange, type WordChangeRanges } from "./types";
import { suffixAlignedPairs } from "./alignment";

const MAX_SOFT_TOKEN_ALIGNMENT_CELLS = 4096;
const MIN_SOFT_TOKEN_SUBSTITUTION_SIMILARITY = 0.45;

export function refinedRangesForChangedTokens(beforeText: string, afterText: string, gaps: ChangedTokenGap[]): WordChangeRanges {
  const ranges = refineGaps(gaps);
  return {
    removed: mergeRanges(rangesAtGraphemeBoundaries(beforeText, ranges.removed)),
    added: mergeRanges(rangesAtGraphemeBoundaries(afterText, ranges.added)),
  };
}

function mergeRanges(ranges: TextRange[]): TextRange[] {
  const merged: TextRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range[0] - previous[1] <= 1) previous[1] = range[1];
    else merged.push([...range]);
  }
  return merged;
}

const whole = ({ start, end }: Token): TextRange => [start, end];

function refineGaps(gaps: ChangedTokenGap[]): WordChangeRanges {
  const removed: TextRange[] = [];
  const added: TextRange[] = [];

  for (const [before, after] of gaps) {
    const cells = before.length * after.length;
    // A lone pair always gets edge refinement, regardless of its similarity.
    const refined =
      cells === 1
        ? refinePair(tokenAt(before, 0), tokenAt(after, 0))
        : cells && cells <= MAX_SOFT_TOKEN_ALIGNMENT_CELLS
          ? refineGroup(before, after)
          : undefined;
    if (refined) {
      removed.push(...refined.removed);
      added.push(...refined.added);
    } else {
      for (const token of before) removed.push(whole(token));
      for (const token of after) added.push(whole(token));
    }
  }
  return { removed: mergeRanges(removed), added: mergeRanges(added) };
}

// Alignment is monotone: emit whole unpaired tokens between pairs in order,
// avoiding two paired-index sets and a second sort over the resulting ranges.
function refineGroup(before: Token[], after: Token[]) {
  const pairs = suffixAlignedPairs(before.length, after.length, (i, j) => substitutionWeight(tokenAt(before, i).value, tokenAt(after, j).value));
  if (!pairs.length) return undefined;
  const removed: TextRange[] = [];
  const added: TextRange[] = [];
  let left = 0;
  let right = 0;
  for (const [i, j] of pairs) {
    while (left < i) removed.push(whole(tokenAt(before, left++)));
    while (right < j) added.push(whole(tokenAt(after, right++)));
    const a = tokenAt(before, left++);
    const b = tokenAt(after, right++);
    if (a.value === b.value) continue;
    const parts = refinePair(a, b);
    removed.push(...(parts?.removed ?? [whole(a)]));
    added.push(...(parts?.added ?? [whole(b)]));
  }
  while (left < before.length) removed.push(whole(tokenAt(before, left++)));
  while (right < after.length) added.push(whole(tokenAt(after, right++)));
  return removed.length || added.length ? { removed, added } : undefined;
}

const comparable = (a: string, b: string) => (isNumberToken(a) && isNumberToken(b)) || (isMeaningfulOperatorToken(a) && isMeaningfulOperatorToken(b));

function substitutionWeight(a: string, b: string) {
  if (a === b) return wordEmphasisTokenWeight(a);
  const identifiers = isIdentifierToken(a) && isIdentifierToken(b);
  if (!identifiers && !comparable(a, b)) return -Infinity;
  const { prefix, suffix } = commonEdges(a, b);
  let similarity = (2 * (prefix + suffix)) / (a.length + b.length);
  if (identifiers) {
    const left = identifierSimilarityParts(a);
    const right = identifierSimilarityParts(b);
    if (left.length && right.length)
      similarity = Math.max(
        similarity,
        unorderedTokenSimilarity(left, right, () => 1),
      );
  }
  return similarity >= MIN_SOFT_TOKEN_SUBSTITUTION_SIMILARITY ? Math.min(wordEmphasisTokenWeight(a), wordEmphasisTokenWeight(b)) * similarity : -Infinity;
}

const narrow = (ranges: TextRange[], token: Token) => !ranges.length || Arr.some(ranges, ([start, end]) => start > token.start || end < token.end);

function refinePair(a: Token, b: Token): WordChangeRanges | undefined {
  const identifiers = isIdentifierToken(a.value) && isIdentifierToken(b.value);
  const text = refineEdges(a, b, identifiers);
  if (!identifiers) return text;
  const left = splitIdentifierToken(a.value, a.start);
  const right = splitIdentifierToken(b.value, b.start);
  if (left.length <= 1 && right.length <= 1) return text;
  const parts = refineGaps(changedTokenGaps(left, right).gaps);
  if (!hasWordChangeRanges(parts)) return text;
  if (!narrow(parts.removed, a) && !narrow(parts.added, b)) return text ?? parts;
  if (!text) {
    const m = identifierSimilarityParts(a.value).length;
    const n = identifierSimilarityParts(b.value).length;
    if (Math.min(m, n) === 1 && m !== n) return undefined;
  } else if ((!text.removed.length || !text.added.length) && width(text) < width(parts)) return text;
  return parts;
}

function width({ removed, added }: WordChangeRanges) {
  return Arr.reduce([...removed, ...added], 0, (sum, [start, end]) => sum + end - start);
}

function refineEdges(a: Token, b: Token, identifiers: boolean) {
  const before = a.value;
  const after = b.value;
  if (before === after || (!identifiers && !comparable(before, after))) return undefined;
  const { prefix, suffix } = commonEdges(before, after);
  if (!prefix && !suffix) return undefined;
  if (identifiers) {
    if (prefix + suffix < 2 && !needsBoundarySafeOffsets(before) && !needsBoundarySafeOffsets(after)) return undefined;
    if (!prefix && before.length !== after.length && Math.min(before.length, after.length) - suffix < 2) return undefined;
  }
  const middle = ({ value, start }: Token): TextRange[] => (prefix + suffix < value.length ? [[start + prefix, start + value.length - suffix]] : []);
  return { removed: middle(a), added: middle(b) };
}
