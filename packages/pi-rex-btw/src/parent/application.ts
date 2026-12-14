import { getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import { loadCodePreviewSettings, registerCodePreviewReplay, type CodePreviewSettings } from "pi-tool-presentation";
import { captureSessionHost, invokeBestEffort, invokeHostCallback, isProjectTrusted } from "pi-cosmic-core/host-session";
import { makePiManagedRuntime } from "pi-cosmic-core/runtime";
import { bestEffortHostBootstrap } from "pi-cosmic-core/runtime/host-bootstrap";
import { makePiSessionRuntimeSlot } from "pi-cosmic-core/runtime/session-runtime";
import { BTW_COMMAND, PARENT_TOOL, type ParentReference } from "../launch.ts";
import { isBtwChild, launchedParent } from "../parent-reference.ts";

/** One line telling the user what the side pane is, short enough for a phone-width pane. */
export const ORIENTATION = {
  sees: "BTW · reads the parent session · nothing goes back",
  blind: "BTW · the parent wasn't saved, so this can't see it",
} as const;

type ParentRuntimeInput = Readonly<{ parent: ParentReference; cwd: string; projectTrusted: boolean }>;

export interface ParentConversationBoundaries {
  readonly loadSettings: (cwd: string, projectTrusted: boolean, signal: AbortSignal) => PromiseLike<CodePreviewSettings | void>;
}

const ORIENTATION_WIDGET = "pi-rex-btw.orientation";

/** The orientation line as Pi's notices look: dim, one column in from the edge. */
export const orientationLine = (message: string, theme: Theme): Component => new Text(theme.fg("dim", message), 1, 0);

/**
 * A widget above the editor rather than a notice: Pi replaces one notice with the next, so a later startup notice would hide it. Pi clears widgets when the
 * session is replaced, so each start sets it.
 */
const orient = (ctx: ExtensionContext, message: string): void => {
  if (invokeHostCallback(() => ctx.hasUI && ctx.mode === "tui", false))
    invokeBestEffort(() => ctx.ui.setWidget(ORIENTATION_WIDGET, (_tui, theme) => orientationLine(message, theme), { placement: "aboveEditor" }));
};

/**
 * Gives a BTW child launched with a parent reference its `parent_conversation` tool, and keeps a line above the editor telling the user what the side pane is.
 * Other sessions register no tool.
 */
export function registerParentConversation(pi: ExtensionAPI, { loadSettings }: ParentConversationBoundaries = { loadSettings: loadCodePreviewSettings }): void {
  const replay = registerCodePreviewReplay(pi, { command: BTW_COMMAND, tools: [PARENT_TOOL] });

  // Replay must register at factory time. Load the reader, schemas and renderers only
  // for sessions with a parent, under the same authority that publishes the tool.
  const slot = makePiSessionRuntimeSlot({
    makeRuntime: () => makePiManagedRuntime(Layer.empty, { agentDirectory: getAgentDir, packageName: "pi-rex-btw" }),
    startup: (input: ParentRuntimeInput) =>
      bestEffortHostBootstrap("pi-rex-btw.preview-settings", (signal) => loadSettings(input.cwd, input.projectTrusted, signal)).pipe(
        Effect.andThen(Effect.tryPromise(() => import("./tool.ts"))),
      ),
    onDeactivated: replay.revokeLive,
    onActivated: (input, session, { registerParentConversationTool }) => {
      const registration = replay.beginActivation(session.isCurrent);
      registerParentConversationTool(pi, input.parent, session.run, registration.shell);
      registration.publish();
    },
  });

  const start = (ctx: ExtensionContext): Promise<void> => {
    const parent = launchedParent(pi);
    if (isBtwChild(pi)) orient(ctx, parent === undefined ? ORIENTATION.blind : ORIENTATION.sees);
    const host = captureSessionHost(ctx);
    if (parent === undefined || !Predicate.isTagged(host, "Captured") || host.aborted) return slot.shutdown();
    return slot.start({ parent, cwd: host.cwd, projectTrusted: isProjectTrusted(ctx) }, host.signal).then(() => undefined);
  };

  pi.on("session_start", (_event, ctx) => start(ctx).finally(replay.finishStartup));

  pi.on("session_shutdown", () => {
    replay.retire();
    return slot.shutdown();
  });
}
