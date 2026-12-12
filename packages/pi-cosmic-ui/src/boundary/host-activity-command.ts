import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import * as Predicate from "effect/Predicate";
import type { ExtensionSubcommand } from "pi-cosmic-core/host-command";
import { withCapturedHostSignal } from "pi-cosmic-core/host-invocation";
import { captureHostSignal, notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import type { ActivitySection } from "../activity/view-protocol.ts";

export interface ActivityCommandActions {
  readonly captureAuthority: () => () => boolean;
  readonly isAvailable: () => boolean;
  readonly openActivity: (signal?: AbortSignal) => Promise<boolean>;
}

type Operation = (
  args: string,
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
) => Promise<void>;

/** Pin the session and turn before loading any part of a producer's command. */
export function activityCommand(actions: ActivityCommandActions, name: ActivitySection) {
  const handler =
    (operation: Operation): ExtensionSubcommand["handler"] =>
    (args, ctx) => {
      const authority = actions.captureAuthority();
      const captured = captureHostSignal(ctx);
      if (!Predicate.isTagged(captured, "Captured")) return Promise.resolve();
      const { signal } = captured;
      const isCurrent = () => authority() && !signal?.aborted;
      if (!isCurrent()) return Promise.resolve();
      return operation(args, withCapturedHostSignal(ctx, signal), isCurrent).catch(
        (cause: unknown) => {
          if (isCurrent()) throw cause;
        },
      );
    };

  const bare = (description: string, terminalOnly: string, unavailable: string) => ({
    description,
    handler: handler((_args, ctx, isCurrent) => {
      if (ctx.mode !== "tui") {
        if (ctx.hasUI) notifyAtHostBoundary(ctx, terminalOnly, "warning");
        return Promise.resolve();
      }
      if (!actions.isAvailable()) {
        notifyAtHostBoundary(ctx, unavailable, "warning");
        return Promise.resolve();
      }
      return actions.openActivity(ctx.signal).then((opened) => {
        if (opened || !isCurrent()) return undefined;
        return notifyAtHostBoundary(
          ctx,
          `/${name} needs Activity from pi-cosmic-ui; install or enable it, then run /reload`,
          "warning",
        );
      });
    }),
  });

  // Keep a single settings owner across concurrent loads so writes remain serialized.
  const settings = <Module>(
    metadata: Omit<ExtensionSubcommand, "handler">,
    load: () => Promise<Module>,
    create: (module: Module) => ExtensionSubcommand,
  ): ExtensionSubcommand => {
    let owner: ExtensionSubcommand | undefined;
    return {
      ...metadata,
      handler: handler((args, ctx, isCurrent) =>
        load().then((module) => {
          if (!isCurrent()) return undefined;
          owner ??= create(module);
          return owner.handler(args, ctx);
        }),
      ),
    };
  };
  return { bare, handler, settings };
}
