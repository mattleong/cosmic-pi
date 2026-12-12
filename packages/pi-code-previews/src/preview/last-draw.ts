import * as Arr from "effect/Array";

/** Keep only the last layout, never a history of widths, animation frames, or streaming text. */
export function lastDraw<Args extends readonly unknown[], Value>(draw: (...args: Args) => Value) {
  let cached: { args: Args; value: Value } | undefined;
  const render = (...args: Args): Value => {
    const prior = cached;
    if (
      prior &&
      prior.args.length === args.length &&
      Arr.every(args, (value, i) => value === prior.args[i])
    )
      return prior.value;
    const value = draw(...args);
    cached = { args, value };
    return value;
  };
  return {
    render,
    invalidate: () => {
      cached = undefined;
    },
  };
}
