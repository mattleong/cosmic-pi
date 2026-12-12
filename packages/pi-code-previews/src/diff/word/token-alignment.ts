import * as Arr from "effect/Array";
import { requiredAt, type WordChangeConfidence } from "./types";
import { tokenAt, wordEmphasisTokenWeight, type WordEmphasisToken } from "./tokens";
import { suffixAlignedPairs } from "./alignment";

const WORD_EMPHASIS_EXACT_LCS_MAX_CELLS = 262_144;

type Anchor = [before: number, after: number];
export type ChangedTokenGap = [removed: WordEmphasisToken[], added: WordEmphasisToken[]];

export function changedTokenGaps(before: WordEmphasisToken[], after: WordEmphasisToken[]) {
  const gaps: ChangedTokenGap[] = [];
  // Exact windows keep high confidence. A unique-anchor split caps the entire
  // alignment at medium, and any window with no usable anchor lowers it to low.
  let confidence: WordChangeConfidence = "high";

  function collect(left: number, end: number, right: number, limit: number) {
    let i = left;
    let j = right;
    let m = end;
    let n = limit;
    const equal = (a: number, b: number) => tokenAt(before, a).value === tokenAt(after, b).value;
    while (i < m && j < n && equal(i, j)) {
      i++;
      j++;
    }
    while (i < m && j < n && equal(m - 1, n - 1)) {
      m--;
      n--;
    }

    const cells = (m - i) * (n - j);
    const large = cells > WORD_EMPHASIS_EXACT_LCS_MAX_CELLS;
    const anchors: Anchor[] = [];
    if (large) {
      const old = uniquePositions(before, i, m);
      const next = uniquePositions(after, j, n);
      for (const [value, a] of old) {
        const b = next.get(value);
        if (a !== undefined && b !== undefined) anchors.push([a, b]);
      }
      if (confidence === "high") confidence = "medium";
      if (anchors.length === 0) confidence = "low";
    } else if (cells) {
      for (const [a, b] of suffixAlignedPairs(m - i, n - j, (x, y) =>
        equal(i + x, j + y) ? wordEmphasisTokenWeight(tokenAt(before, i + x).value) : -Infinity,
      ))
        anchors.push([i + a, j + b]);
    }

    const split = large && anchors.length > 0;
    const ordered = split ? increasingAnchors(anchors) : anchors;
    ordered.push([m, n]);
    for (const [a, b] of ordered) {
      if (i < a || j < b) {
        if (split) collect(i, a, j, b);
        else gaps.push([before.slice(i, a), after.slice(j, b)]);
      }
      i = a + 1;
      j = b + 1;
    }
  }

  collect(0, before.length, 0, after.length);
  return { gaps, confidence };
}

function uniquePositions(tokens: WordEmphasisToken[], start: number, end: number) {
  const positions = new Map<string, number | undefined>();
  for (let i = start; i < end; i++) {
    const { value } = tokenAt(tokens, i);
    positions.set(value, positions.has(value) ? undefined : i);
  }
  return positions;
}

// Longest increasing subsequence of after positions, in before order.
function increasingAnchors(candidates: Anchor[]): Anchor[] {
  const tails: Anchor[] = [];
  const previous = new Map<Anchor, Anchor>();
  for (const anchor of candidates) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (requiredAt(tails, middle, "anchor")[1] < anchor[1]) low = middle + 1;
      else high = middle;
    }
    const prior = tails[low - 1];
    if (prior) previous.set(anchor, prior);
    tails[low] = anchor;
  }
  const ordered: Anchor[] = [];
  for (let tail = tails.at(-1); tail; tail = previous.get(tail)) ordered.push(tail);
  return Arr.reverse(ordered);
}
