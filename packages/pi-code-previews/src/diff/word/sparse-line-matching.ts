import * as Arr from "effect/Array";
import * as Num from "effect/Number";
import type { ChangedLineSimilarity } from "./line-similarity";
import { competingValues } from "./line-pair-scoring";

type Candidate = { i: number; j: number; evidence: number; shared: number; unique: boolean };

const MAX_FEATURE_LINES_PER_SIDE = 3;
const MAX_CANDIDATES_PER_LINE = 8;

function featurePositions(lines: ChangedLineSimilarity["removed"]) {
  const positions = new Map<string, number[]>();
  Arr.forEach(lines, ({ features }, position) => {
    for (const feature of new Set(features)) {
      const group = positions.get(feature);
      if (group) group.push(position);
      else positions.set(feature, [position]);
    }
  });
  return positions;
}

function byEvidence(a: Candidate, b: Candidate) {
  return Num.sign(
    Number(b.unique) - Number(a.unique) ||
      b.evidence - a.evidence ||
      b.shared - a.shared ||
      Math.abs(a.i - a.j) - Math.abs(b.i - b.j) ||
      a.i - b.i ||
      a.j - b.j,
  );
}

function top(candidates: Candidate[], axis: "i" | "j") {
  const groups = new Map<number, Candidate[]>();
  for (const candidate of candidates) {
    const index = candidate[axis];
    const group = groups.get(index);
    if (group) group.push(candidate);
    else groups.set(index, [candidate]);
  }
  return new Set(Arr.flatMap([...groups.values()], (group) => Arr.sort(group, byEvidence).slice(0, MAX_CANDIDATES_PER_LINE)));
}

export function sparseAnchors({ removed, added, tokenWeight }: ChangedLineSimilarity, scoreAt: (i: number, j: number) => number) {
  const right = featurePositions(added);
  const candidates = new Map<number, Candidate>();
  for (const [feature, rows] of featurePositions(removed)) {
    const columns = right.get(feature);
    if (!columns || rows.length > MAX_FEATURE_LINES_PER_SIDE || columns.length > MAX_FEATURE_LINES_PER_SIDE) continue;
    const weight = tokenWeight(feature);
    if (weight < 1) continue;
    for (const i of rows) {
      for (const j of columns) {
        const key = i * added.length + j;
        const candidate = candidates.get(key) ?? { i, j, evidence: 0, shared: 0, unique: false };
        candidate.shared++;
        candidate.evidence += weight;
        candidate.unique ||= rows.length === 1 && columns.length === 1;
        candidates.set(key, candidate);
      }
    }
  }

  // Evidence competes across every candidate. Similarity competes only
  // within the short list, including entries too weak to become anchors.
  const all = [...candidates.values()];
  const rival = competingValues(all, (c) => c.evidence);
  const rows = top(all, "i");
  const columns = top(all, "j");
  const scored = Arr.map(
    Arr.filter(all, (c) => rows.has(c) && columns.has(c)),
    (c) => {
      const competing = rival(c);
      const strong = (c.unique || c.shared >= 2) && c.evidence - competing > 1 && competing < c.evidence * 0.9;
      return { ...c, strong, score: scoreAt(c.i, c.j) };
    },
  );
  const best = competingValues(scored, (c) => c.score);
  const diagonal = (k: number) => (k < Math.min(removed.length, added.length) ? scoreAt(k, k) : 0);
  type Scored = (typeof scored)[number];
  const ordered = Arr.sort(scored, (a: Scored, b: Scored) => Num.sign(b.score - a.score) || byEvidence(a, b));
  return {
    ordered,
    rival: (candidate: Scored) => {
      const { i, j } = candidate;
      return Math.max(best(candidate), i === j ? 0 : Math.max(diagonal(i), diagonal(j)));
    },
  };
}
