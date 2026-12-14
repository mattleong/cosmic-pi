import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { decodeThinkingLevel, directoryModelPreference, type SavedDirectoryModelPreference } from "../config/schema.ts";

const SelectedModelSchema = Schema.Struct({ provider: Schema.String, id: Schema.String });

class DirectoryModelHostError extends Schema.TaggedError<DirectoryModelHostError, { readonly brand: unique symbol }>()("DirectoryModelHostError", {
  message: Schema.String,
}) {}

const hostError = (message: string) => () => DirectoryModelHostError.make({ message });

export const captureSelectedModel = decodeUnknownOrUndefined(SelectedModelSchema);

/** Keep Pi's receivers and live getters at the boundary. No registration or unrelated host capability leaves it. */
export const directoryModelHost = (ctx: ExtensionContext, pi: Pick<ExtensionAPI, "setModel" | "getThinkingLevel" | "setThinkingLevel">) => ({
  getThinkingLevel: () => pi.getThinkingLevel(),
  setThinkingLevel: (level: Parameters<ExtensionAPI["setThinkingLevel"]>[0]) => pi.setThinkingLevel(level),
  setModel: (model: Parameters<ExtensionAPI["setModel"]>[0]) => pi.setModel(model),
  currentModel: () => captureSelectedModel(ctx.model),
  findModel: (provider: string, id: string) => ctx.modelRegistry.find(provider, id),
});
export type DirectoryModelHost = ReturnType<typeof directoryModelHost>;

export const captureContextModel = (host: DirectoryModelHost) => invokeHostCallback(host.currentModel, undefined);

const thinkingReadError = hostError("Couldn't read Pi's thinking level, so it wasn't saved for this directory\nPick it again with /thinking to save it");

export const readThinkingLevel = (host: DirectoryModelHost) =>
  Effect.try(() => decodeThinkingLevel(host.getThinkingLevel())).pipe(Effect.flatMap(Effect.fromNullishOr), Effect.mapError(thinkingReadError));

/** How the restore notice and warnings name a saved model: `provider/model`. */
export const savedModelLabel = (preference: Pick<SavedDirectoryModelPreference, "provider" | "model">) => `${preference.provider}/${preference.model}`;

export const applyHostPreference = Effect.fn("DirectoryModelHost.apply")(function* (host: DirectoryModelHost, preference: SavedDirectoryModelPreference) {
  const saved = savedModelLabel(preference);
  const { provider, model: id, thinkingLevel, cwd } = preference;
  const read = <A>(what: string, get: () => A) =>
    Effect.try({
      try: get,
      catch: hostError(`Couldn't read Pi's ${what}, so ${saved}, saved for this directory, wasn't restored\nPick it with /model to use it`),
    });
  const current = yield* read("current model", host.currentModel);
  const switching = current?.provider !== provider || current.id !== id;
  if (switching) {
    const model = yield* read("model list", () => host.findModel(provider, id));
    if (!model) return yield* hostError(`${saved}, saved for this directory, isn't available\nPick another model with /model to replace it`)();
    // Pi cannot cancel a model switch. Masking keeps an interrupted restore from abandoning a
    // switch that may still land; replacement therefore waits for Pi to settle it.
    const applied = yield* Effect.uninterruptible(
      Effect.tryPromise({
        try: () => host.setModel(model),
        catch: hostError(`Couldn't switch to ${saved}, saved for this directory\nPick it with /model to try again`),
      }),
    );
    if (!applied)
      return yield* hostError(`${saved}, saved for this directory, isn't signed in\nRun /login ${preference.provider}, or pick another model with /model`)();
  }
  const before = yield* readThinkingLevel(host).pipe(Effect.orElseSucceed(() => undefined));
  if (thinkingLevel !== undefined)
    yield* Effect.try({
      try: () => host.setThinkingLevel(thinkingLevel),
      catch: hostError(`Couldn't restore thinking level ${thinkingLevel}, saved for this directory\nSet it with /thinking ${thinkingLevel} to try again`),
    });
  const after = yield* readThinkingLevel(host);
  return {
    preference: directoryModelPreference(cwd, provider, id, after),
    /** Whether the restore changed Pi's model or thinking level, so it is worth a notice. */
    changed: switching || before !== after,
  };
});
