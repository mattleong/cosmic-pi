import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { childCommand, splitDirection, type ChildLaunch } from "./launch.ts";
import { RexClient } from "./rex.ts";

type SessionLaunch = Pick<ChildLaunch, "shell" | "extensionPath" | "agentDirectory">;
export interface RexBtwInput extends SessionLaunch {
  readonly cwd: string;
  readonly callerBlockId: string;
}

export type BtwRequest = Omit<ChildLaunch, keyof SessionLaunch>;

const makeRexBtw = Effect.fn("RexBtw.make")(function* (input: RexBtwInput) {
  const rex = yield* RexClient;
  // The gate protects the session's stack of confirmed splits, including missing-pane cleanup.
  const panes: string[] = [];
  const gate = yield* Semaphore.make(1);

  const splitBeside = Effect.fn("RexBtw.splitBeside")(function* (
    anchorBlockId: string,
    request: BtwRequest,
  ) {
    const anchor = { callerBlockId: input.callerBlockId, anchorBlockId };
    const columns = yield* rex.paneColumns(anchor);
    const { shell, extensionPath, agentDirectory } = input;
    const blockId = yield* rex.split({
      ...anchor,
      direction: splitDirection(columns),
      cwd: input.cwd,
      command: childCommand({ ...request, shell, extensionPath, agentDirectory }),
    });
    panes.push(blockId);
    return blockId;
  });

  const open = Effect.fn("RexBtw.open")(
    function* (request: BtwRequest) {
      while (Arr.isArrayNonEmpty(panes)) {
        const opened = yield* splitBeside(Arr.lastNonEmpty(panes), request).pipe(
          Effect.catchIf(
            (error) => error.reason === "anchorMissing",
            () => Effect.void,
          ),
        );
        if (opened !== undefined) return opened;
        // Only a confirmed missing target proves Rex didn't already create a pane.
        panes.pop();
      }
      return yield* splitBeside(input.callerBlockId, request);
    },
    (effect) => gate.withPermit(effect),
  );

  return { open };
});

export class RexBtw extends Context.Service<RexBtw>()("pi-rex-btw/btw/RexBtw", {
  make: makeRexBtw,
}) {
  static readonly layer = (input: RexBtwInput) => Layer.effect(this, makeRexBtw(input));
}
