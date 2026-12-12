export const MIN_ANCHOR_SCORE = 0.45;
export const MIN_POSITIONAL_SCORE = 0.28;
export const MIN_CROSSING_SCORE = 0.72;

export function ambiguous(score: number, rival: number) {
  return rival >= MIN_POSITIONAL_SCORE && (score - rival <= 0.06 || rival >= score * 0.92);
}

export function highConfidence(score: number, rival: number) {
  return score >= MIN_CROSSING_SCORE && score - rival >= 0.12 && rival <= score * 0.85;
}

// The strongest *other* candidate for either line, including ties.
// Two maxima per axis suffice; no scan per candidate on large changes.
export function competingValues<T extends { i: number; j: number }>(candidates: T[], value: (candidate: T) => number) {
  const competitors = (axis: "i" | "j") => {
    const best = new Map<number, [number, number]>();
    for (const candidate of candidates) {
      const position = candidate[axis];
      const [first, second] = best.get(position) ?? [0, 0];
      const score = value(candidate);
      if (score >= first) best.set(position, [score, first]);
      else if (score > second) best.set(position, [first, score]);
    }
    return (candidate: T) => {
      const [first, second] = best.get(candidate[axis]) ?? [0, 0];
      return first === value(candidate) ? second : first;
    };
  };
  const row = competitors("i");
  const column = competitors("j");
  return (candidate: T) => Math.max(row(candidate), column(candidate));
}
