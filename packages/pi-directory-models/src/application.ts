import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { makePiManagedRuntime } from "pi-cosmic-core/runtime";
import { makePiSessionRuntimeSlot } from "pi-cosmic-core/runtime/session-runtime";
import { notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { nodePath } from "pi-cosmic-core/platform/node-builtins";
import { captureExplicitPreferenceArgument } from "./boundary/host-cli.ts";
import { captureSelectedModel, directoryModelHost } from "./boundary/host-model.ts";
import { captureDirectorySession } from "./boundary/host-session.ts";
import { registerDirectoryModelsCommand } from "./command.ts";
import { decodeThinkingLevel } from "./config/schema.ts";
import { STORE_DIRECTORY } from "./config/store.ts";
import { directoryModelsLayer } from "./layer.ts";
import { DirectoryModelPreferenceService, storeWriteWarning, type DirectoryModelSessionInput } from "./preference/service.ts";

const warn = (ctx: ExtensionContext, message: string) => notifyAtHostBoundary(ctx, message, "warning");

const unavailable = (ctx: ExtensionContext, reason: string) =>
  warn(ctx, `Directory Models couldn't ${reason}, so models aren't restored or saved\nStart a new session with /new to try again`);

interface DirectoryModelSession extends DirectoryModelSessionInput {
  readonly ctx: ExtensionContext;
}

export function registerDirectoryModelsApplication(pi: ExtensionAPI, explicitPreference: boolean = captureExplicitPreferenceArgument()): void {
  const slot = makePiSessionRuntimeSlot({
    makeRuntime: (input: DirectoryModelSession, isCurrent) => {
      return makePiManagedRuntime(
        pi,
        directoryModelsLayer(input, (message, level) => {
          if (isCurrent()) notifyAtHostBoundary(input.ctx, message, level);
        }),
        { agentDirectory: getAgentDir, packageName: "pi-directory-models" },
      );
    },
    startup: () => DirectoryModelPreferenceService.use((service) => service.initialize),
    onStartFailure: ({ ctx }) => unavailable(ctx, "start"),
  });

  registerDirectoryModelsCommand(pi, slot);

  pi.on("session_start", (event, ctx) => {
    const captured = captureDirectorySession(event, ctx);
    if (!captured) {
      unavailable(ctx, "read this session");
      return slot.shutdown();
    }
    const { cwd, fresh, signal } = captured;
    return slot.start({ ctx, models: directoryModelHost(ctx), cwd, fresh, explicitPreference }, signal).then(() => undefined);
  });

  const persist = (ctx: ExtensionContext) => {
    const session = slot.current();
    return session?.run(DirectoryModelPreferenceService.use((service) => service.remember)).catch(() => {
      session.publish(() => warn(ctx, storeWriteWarning(nodePath.join(getAgentDir(), STORE_DIRECTORY), ctx.cwd)));
    });
  };

  pi.on("model_select", (event, ctx) => {
    if (event.source === "restore" || !captureSelectedModel(event.model)) return undefined;
    return persist(ctx);
  });

  pi.on("thinking_level_select", (event, ctx) => {
    if (!decodeThinkingLevel(event.level)) return undefined;
    return persist(ctx);
  });

  pi.on("session_shutdown", () => slot.shutdown());
}
