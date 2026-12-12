import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import { clipText } from "pi-cosmic-core/display";
import { registerExtensionCommand } from "pi-cosmic-core/host-command";
import { captureHostSignal, notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import type { PiSessionRuntimeSlot } from "pi-cosmic-core/runtime/session-runtime";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { savedModelLabel } from "./boundary/host-model.ts";
import { DirectoryModelPreferenceService } from "./preference/service.ts";

type CommandSlot = Pick<
  PiSessionRuntimeSlot<never, DirectoryModelPreferenceService>,
  "run" | "isActive" | "captureAuthority"
>;

const display = (value: string) => clipText(sanitizeTerminalLine(value), 240);
const retry = "Check the preference with /directory-models status";

const runCommand = Effect.fn("DirectoryModels.command")(function* (
  action: "status" | "forget",
  ctx: ExtensionCommandContext,
  isCurrent: () => boolean,
) {
  const notify = (message: string, level: "info" | "warning" = "info") => {
    if (isCurrent()) notifyAtHostBoundary(ctx, message, level);
  };
  const service = yield* DirectoryModelPreferenceService;
  const inspection = yield* Effect.result(service.inspect);
  if (Result.isFailure(inspection))
    return notify(
      "Couldn't resolve this directory\nCheck that it still exists, then try again",
      "warning",
    );
  const { identified, saved, model, thinking } = inspection.success;
  const directory = display(formatDisplayPath(identified.canonicalCwd, ""));
  const file = display(formatDisplayPath(identified.preferencePath, identified.canonicalCwd));
  const current = `Current: ${model ? display(`${model.provider}/${model.id}`) : "no model available"} · thinking ${thinking ?? "unavailable"}`;
  if (Result.isFailure(saved)) {
    const problem = Match.value(saved.failure.reason).pipe(
      Match.when("foreign", () => "belongs to another directory"),
      Match.when("invalid", () => "is invalid"),
      Match.orElse(() => "couldn't be read"),
    );
    return notify(
      `Saved model file ${problem}\nDirectory: ${directory}\n${current}\nCheck the file:\n  ${file}`,
      "warning",
    );
  }
  const preference = saved.success;
  const label = preference
    ? `${display(savedModelLabel(preference))} · thinking ${preference.thinkingLevel ?? (preference.invalidThinkingLevel ? "invalid" : "not saved")}`
    : "none";
  if (action === "status") {
    const report = `Directory: ${directory}\nSaved: ${label}\n${current}`;
    if (preference?.invalidThinkingLevel)
      return notify(
        `Saved thinking level is invalid\n${report}\nUse /thinking to replace it`,
        "warning",
      );
    return notify(report);
  }
  if (!preference) return notify(`No model saved for ${directory}`);
  if (!ctx.hasUI)
    return notify("Run /directory-models forget in an interactive session to confirm", "warning");
  const confirmed = yield* Effect.tryPromise((signal) => {
    if (!isCurrent()) return Promise.resolve(false);
    return ctx.ui.confirm(
      "Forget this directory's saved model?",
      `${directory}\n${label}\nThe current session won't change.`,
      { signal },
    );
  }).pipe(Effect.result);
  if (Result.isFailure(confirmed))
    return notify("Couldn't confirm removal\nTry /directory-models forget again", "warning");
  if (!confirmed.success || !isCurrent()) return undefined;
  const removal = yield* Effect.result(service.forget(identified, preference.document));
  if (Result.isFailure(removal))
    return notify(
      `Couldn't remove the saved model\nCheck file permissions and links:\n  ${file}`,
      "warning",
    );
  if (!removal.success)
    return notify(`The saved model changed. Nothing was removed\n${retry}`, "warning");
  return notify(`Forgot the saved model for ${directory}\nThe current session is unchanged`);
});

export function registerDirectoryModelsCommand(pi: ExtensionAPI, slot: CommandSlot): void {
  const handle = (action: "status" | "forget") => (args: string, ctx: ExtensionCommandContext) => {
    if (args)
      return notifyAtHostBoundary(
        ctx,
        `This command takes no arguments: /directory-models ${action}`,
        "warning",
      );
    const captured = captureHostSignal(ctx);
    if (!Predicate.isTagged(captured, "Captured") || !slot.isActive())
      return notifyAtHostBoundary(ctx, "Directory Models isn't available\nTry /reload", "warning");
    const { signal } = captured;
    const active = slot.captureAuthority();
    const isCurrent = () => active() && !signal?.aborted;
    return slot.run(runCommand(action, ctx, isCurrent), signal).catch(() => {
      if (isCurrent())
        notifyAtHostBoundary(ctx, `Directory Models couldn't finish\n${retry}`, "warning");
    });
  };
  registerExtensionCommand(pi, {
    name: "directory-models",
    description: "Model saved for this directory",
    subcommands: [
      { name: "status", description: "Compare models", handler: handle("status") },
      { name: "forget", description: "Forget saved model", handler: handle("forget") },
    ],
  });
}
