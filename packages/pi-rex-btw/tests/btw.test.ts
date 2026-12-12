import { it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect } from "vitest";
import { RexBtw, type BtwRequest } from "../src/btw.ts";
import { RexBtwError, RexClient, type RexClientContract, type RexSplitInput } from "../src/rex.ts";

const CALLER = "block:caller";
const REQUEST: BtwRequest = {
  prompt: "why?",
  model: undefined,
  thinkingLevel: undefined,
  parent: { id: "019fd4cd-4c88-7564-8b67-3b917b42df51", path: "/sessions/parent.jsonl" },
};

interface FakeRex {
  readonly splits: RexSplitInput[];
  readonly closed: Set<string>;
  splitFailure?: RexBtwError | undefined;
}

const fakeRex = (columns = 120) => {
  const state: FakeRex = { splits: [], closed: new Set() };
  let next = 0;
  const contract: RexClientContract = {
    paneColumns: (anchor) =>
      state.closed.has(anchor.anchorBlockId)
        ? Effect.fail(RexBtwError.make({ reason: "anchorMissing", message: "gone" }))
        : Effect.succeed(columns),
    split: (input) => {
      if (state.splitFailure) {
        const failure = state.splitFailure;
        state.splitFailure = undefined;
        return Effect.fail(failure);
      }
      state.splits.push(input);
      next += 1;
      return Effect.succeed(`block:btw-${next}`);
    },
  };
  return { state, layer: Layer.succeed(RexClient, contract) };
};

const btwLayer = (rex: Layer.Layer<RexClient>) =>
  RexBtw.layer({
    cwd: "/projects/demo",
    extensionPath: "/extensions/pi-rex-btw/",
    agentDirectory: undefined,
    shell: "/bin/zsh",
    callerBlockId: CALLER,
  }).pipe(Layer.provide(rex));

describe("BTW pane placement", () => {
  it.effect("splits the caller first, then stacks beside the newest BTW pane", () => {
    const rex = fakeRex();
    return Effect.gen(function* () {
      const btw = yield* RexBtw;
      expect(yield* btw.open(REQUEST)).toBe("block:btw-1");
      expect(yield* btw.open(REQUEST)).toBe("block:btw-2");
      expect(Arr.map(rex.state.splits, (split) => split.anchorBlockId)).toEqual([
        CALLER,
        "block:btw-1",
      ]);
      expect(rex.state.splits[0]?.cwd).toBe("/projects/demo");
    }).pipe(Effect.provide(btwLayer(rex.layer)));
  });

  it.effect("uses the newest surviving BTW pane even if another closes during the split", () => {
    const rex = fakeRex();
    return Effect.gen(function* () {
      const btw = yield* RexBtw;
      const first = yield* btw.open(REQUEST);
      const second = yield* btw.open(REQUEST);
      const third = yield* btw.open(REQUEST);
      rex.state.closed.add(third);
      // The second pane closes between measuring its width and splitting beside it.
      rex.state.splitFailure = RexBtwError.make({ reason: "anchorMissing", message: "gone" });
      const fourth = yield* btw.open(REQUEST);
      yield* btw.open(REQUEST);
      expect(Arr.map(rex.state.splits, (split) => split.anchorBlockId)).toEqual([
        CALLER,
        first,
        second,
        first,
        fourth,
      ]);
    }).pipe(Effect.provide(btwLayer(rex.layer)));
  });

  it.effect("falls back to the caller when all BTW panes were closed", () => {
    const rex = fakeRex();
    return Effect.gen(function* () {
      const btw = yield* RexBtw;
      yield* btw.open(REQUEST);
      rex.state.closed.add("block:btw-1");
      expect(yield* btw.open(REQUEST)).toBe("block:btw-2");
      expect(yield* btw.open(REQUEST)).toBe("block:btw-3");
      expect(Arr.map(rex.state.splits, (split) => split.anchorBlockId)).toEqual([
        CALLER,
        CALLER,
        "block:btw-2",
      ]);
    }).pipe(Effect.provide(btwLayer(rex.layer)));
  });

  it.effect("doesn't retry when a split may already have opened a pane", () => {
    const rex = fakeRex();
    return Effect.gen(function* () {
      const btw = yield* RexBtw;
      yield* btw.open(REQUEST);
      const second = yield* btw.open(REQUEST);
      rex.state.splitFailure = RexBtwError.make({ reason: "uncertain", message: "maybe" });
      expect((yield* Effect.flip(btw.open(REQUEST))).reason).toBe("uncertain");
      yield* btw.open(REQUEST);
      expect(Arr.map(rex.state.splits, (split) => split.anchorBlockId)).toEqual([
        CALLER,
        "block:btw-1",
        second,
      ]);
    }).pipe(Effect.provide(btwLayer(rex.layer)));
  });

  it.effect("splits narrow panes downward", () => {
    const rex = fakeRex(60);
    return Effect.gen(function* () {
      yield* (yield* RexBtw).open(REQUEST);
      expect(rex.state.splits[0]?.direction).toBe("below");
    }).pipe(Effect.provide(btwLayer(rex.layer)));
  });
});
