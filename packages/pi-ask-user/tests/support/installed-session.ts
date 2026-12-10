import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  createCodemodeExtension,
  SessionManager,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import { step } from "pi-cosmic-core/testing";
import {
  fauxAssistantMessage,
  fauxModels,
  fauxToolCall,
  quietLoader,
  quietSettings,
} from "pi-cosmic-core/testing/sdk";
import { vi } from "vitest";

// Pi resolves the package directory through package.json's `pi.extensions`, as for an installed
// package, so the session runs the extension's real entry and wiring.
const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));

/**
 * A TUI-mode Pi session with native codemode and this package loaded from its directory. Call
 * `withoutRelayMarker` in the test file, since a subagent child's session has no questionnaire
 * tools; its env cleanup also restores the agent directory stubbed here.
 */
export const installedCodemodeSession = Effect.fn("installedCodemodeSession")(function* (
  uiContext: ExtensionUIContext,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "pi-ask-user-installed-" });
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  const { fake, models } = yield* fauxModels("ask-user-installed-test");
  const settingsManager = quietSettings({ defaultTools: ["+codemode"] });
  const resourceLoader = yield* quietLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    additionalExtensionPaths: [packageDirectory],
    extensionFactories: [{ name: "codemode", builtin: true, factory: createCodemodeExtension() }],
  });
  const { session } = yield* Effect.acquireRelease(
    step(() =>
      createAgentSession({
        cwd: directory,
        agentDir: directory,
        model: fake.getModel(),
        modelRuntime: models,
        settingsManager,
        sessionManager: SessionManager.inMemory(directory),
        resourceLoader,
      }),
    ),
    ({ session: created }) =>
      step(() => created.abort()).pipe(
        Effect.andThen(
          step(() => created.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })),
        ),
        Effect.ensuring(Effect.sync(() => created.dispose())),
      ),
  );
  yield* step(() => session.bindExtensions({ mode: "tui", uiContext }));
  // One model turn that runs `code` as a codemode script and returns its tool result.
  const run = Effect.fn("installedCodemodeSession.run")(function* (code: string) {
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Script finished"),
    ]);
    yield* step(() => session.prompt("Run the script"));
    const message = Option.getOrUndefined(
      Arr.findLast(
        session.agent.state.messages,
        (candidate) => candidate.role === "toolResult" && candidate.toolName === "codemode",
      ),
    );
    if (message?.role !== "toolResult")
      return yield* Effect.die(new Error("The agent loop returned no codemode result."));
    const text = Fn.pipe(
      message.content,
      Arr.filter((part) => part.type === "text"),
      Arr.map((part) => part.text),
      Arr.join("\n"),
    );
    return { text, isError: message.isError };
  });
  return { session, run };
});
