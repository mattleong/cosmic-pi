import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { childCommand, splitDirection, type ChildLaunch } from "./launch.ts";
import { RexClient } from "./rex.ts";

export interface RexBtwInput {
  readonly cwd: string;
  readonly extensionPath: string;
  readonly agentDirectory: string | undefined;
  readonly shell: string | undefined;
  readonly callerBlockId: string;
}

export type BtwRequest = Omit<ChildLaunch, "shell" | "extensionPath" | "agentDirectory">;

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
    const blockId = yield* rex.split({
      ...anchor,
      direction: splitDirection(columns),
      cwd: input.cwd,
      command: childCommand({
        ...request,
        shell: input.shell,
        extensionPath: input.extensionPath,
        agentDirectory: input.agentDirectory,
      }),
    });
    panes.push(blockId);
    return blockId;
  });

  const open = Effect.fn("RexBtw.open")(function* (request: BtwRequest) {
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
  });

  return { open: (request: BtwRequest) => gate.withPermit(open(request)) };
});

export class RexBtw extends Context.Service<RexBtw>()("pi-rex-btw/btw/RexBtw", {
  make: makeRexBtw,
}) {
  static readonly layer = (input: RexBtwInput) => Layer.effect(this, makeRexBtw(input));
}
