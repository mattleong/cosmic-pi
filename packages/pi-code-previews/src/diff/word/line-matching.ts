import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { requiredAt, type WordChangeConfidence } from "./types";
import type { AddedDiffLine, RemovedDiffLine } from "../parse";
import { prefixAlignedPairs } from "./alignment";
import { changedLineSimilarity, lineSimilarity, hasUniqueSharedSimilarityFeature } from "./line-similarity";
import type { IndexedChangedLine } from "./changed-line";
import { ambiguous, competingValues, highConfidence, MIN_ANCHOR_SCORE, MIN_POSITIONAL_SCORE, MIN_CROSSING_SCORE } from "./line-pair-scoring";
import { sparseAnchors } from "./sparse-line-matching";

export type ChangedLinePair = { removedIndex: number; addedIndex: number; confidence: WordChangeConfidence };

const MAX_DENSE_CELLS = 1024;
const MAX_AMBIGUITY_CELLS = 10_000;

export function matchChangedLines(removed: Array<IndexedChangedLine<RemovedDiffLine>>, added: Array<IndexedChangedLine<AddedDiffLine>>): ChangedLinePair[] {
  const m = removed.length;
  const n = added.length;
  if (!m || !n) return [];
  const similarity = changedLineSimilarity(removed, added);
  const sparse = m * n > MAX_DENSE_CELLS;
  const cache = m * n <= MAX_AMBIGUITY_CELLS ? new Map<number, number>() : undefined;
  const scoreAt = (i: number, j: number) => {
    const key = i * n + j;
    const cached = cache?.get(key);
    if (cached !== undefined) return cached;
    const score = lineSimilarity(similarity, i, j, sparse ? undefined : MIN_POSITIONAL_SCORE);
    cache?.set(key, score);
    return score;
  };

  // Both strategies claim rows and columns exactly once. Positions here are
  // in the two filtered arrays, not the original mixed diff block.
  const usedRows = new Set<number>();
  const usedColumns = new Set<number>();
  const pairs: { i: number; j: number; confidence: WordChangeConfidence }[] = [];
  const available = (i: number, j: number) => !usedRows.has(i) && !usedColumns.has(j);
  const rival = (i: number, j: number, unclaimedOnly = false) => {
    let best = 0;
    for (let k = 0; k < n; k++) if (k !== j && (!unclaimedOnly || !usedColumns.has(k))) best = Math.max(best, scoreAt(i, k));
    for (let k = 0; k < m; k++) if (k !== i && (!unclaimedOnly || !usedRows.has(k))) best = Math.max(best, scoreAt(k, j));
    return best;
  };
  const claim = (i: number, j: number, score: number, other: number) => {
    if (ambiguous(score, other)) return;
    usedRows.add(i);
    usedColumns.add(j);
    pairs.push({ i, j, confidence: highConfidence(score, other) ? "high" : "medium" });
  };
  const positional = (i: number, j: number) => {
    if (!available(i, j)) return;
    const score = scoreAt(i, j);
    if (score < MIN_POSITIONAL_SCORE) return;
    const unique = sparse && hasUniqueSharedSimilarityFeature(similarity, i, j);
    if (unique || cache) claim(i, j, score, unique ? 0 : rival(i, j));
  };

  if (sparse) {
    const anchors = sparseAnchors(similarity, scoreAt);
    for (const candidate of anchors.ordered) {
      const { i, j, score, strong } = candidate;
      if (!strong || score < MIN_ANCHOR_SCORE || !available(i, j)) continue;
      const other = anchors.rival(candidate);
      if (score > other) claim(i, j, score, other);
    }
    for (let k = 0; k < Math.min(m, n); k++) positional(k, k);
  } else {
    // Align ordered anchors first, pairing the intervening gaps by position.
    const anchors = prefixAlignedPairs(m, n, (i, j) => {
      const score = scoreAt(i, j);
      return score >= MIN_ANCHOR_SCORE ? score + 0.01 : -Infinity;
    });
    if (m === 1 && n === 1 && !anchors.length) claim(0, 0, 0, 0);
    anchors.push([m, n]);
    let row = 0;
    let column = 0;
    for (const [i, j] of anchors) {
      while (row < i && column < j) positional(row++, column++);
      if (i < m) positional(i, j);
      row = i + 1;
      column = j + 1;
    }
    // Strong crossings need only beat still-available rivals. Weaker
    // crossings must be reciprocal best matches across the entire block.
    const crossings = Arr.flatMap(removed, (_, i) => Arr.map(added, (_line, j) => ({ i, j, score: scoreAt(i, j) })));
    const competition = competingValues(crossings, (candidate) => candidate.score);
    const eligible = Arr.filter(crossings, ({ i, j, score }) => available(i, j) && score >= MIN_ANCHOR_SCORE);
    for (const candidate of Arr.sortWith(eligible, (c) => c.score, Order.flip(Order.Number))) {
      const { i, j, score } = candidate;
      if (!available(i, j)) continue;
      if (score >= MIN_CROSSING_SCORE) {
        const remaining = rival(i, j, true);
        if (highConfidence(score, remaining)) {
          claim(i, j, score, remaining);
          continue;
        }
      }
      claim(i, j, score, competition(candidate));
    }
  }
  return Arr.map(
    Arr.sortWith(pairs, (p) => p.i, Order.Number),
    ({ i, j, confidence }) => ({
      removedIndex: requiredAt(removed, i, "changed line").index,
      addedIndex: requiredAt(added, j, "changed line").index,
      confidence,
    }),
  );
}
