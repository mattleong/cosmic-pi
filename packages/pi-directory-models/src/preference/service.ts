import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import type { JsonObject } from "pi-cosmic-core/platform/json-document";
import { PiApi } from "pi-cosmic-core/runtime/pi-api";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import { applyHostPreference, captureContextModel, readThinkingLevel, savedModelLabel, type DirectoryModelHost } from "../boundary/host-model.ts";
import { directoryModelPreference, equivalentPreference, type DirectoryModelPreference } from "../config/schema.ts";
import { DirectoryModelStore, type DirectoryIdentity, type DirectoryModelStoreError } from "../config/store.ts";

export interface DirectoryModelSessionInput {
  readonly models: DirectoryModelHost;
  readonly cwd: string;
  readonly fresh: boolean;
  readonly explicitPreference: boolean;
}

export type DirectoryModelNotify = (message: string, level: "info" | "warning") => void;

/** The preference file as the user would find it, with the home directory as `~`. */
const shownPath = (identified: DirectoryIdentity) => formatDisplayPath(identified.preferencePath, identified.canonicalCwd);

// Choosing a model or thinking level rewrites the file, so that is every read warning's recovery.
const readWarning = (reason: DirectoryModelStoreError["reason"], identified: DirectoryIdentity) => {
  const path = shownPath(identified);
  const kept = "so Pi kept its current model";
  const replace = "Pick a model with /model to replace it";
  if (reason === "invalid") return `The saved model for this directory is invalid, ${kept}\n${replace}, or fix ${path}`;
  if (reason === "foreign") return `The saved model file for this directory names another directory, ${kept}\n${replace}, or check ${path}`;
  return `Couldn't read the saved model for this directory, ${kept}\nCheck that ${path} is readable`;
};
const THINKING_LEVEL_WARNING = "The thinking level saved for this directory is invalid, so Pi kept its current level\nPick one with /thinking to replace it";
const IDENTIFY_WARNING =
  "Couldn't resolve this directory's path, so its model isn't remembered in this session\nCheck that the directory still exists, then start a session with /new to try again";
const writeWarningAt = (shown: string) => `Couldn't save the model for this directory\nCheck that you can write to ${shown}`;
/** A save that failed before its file was known names the folder that holds every preference file, so it gives the same next step. */
export const storeWriteWarning = (storeDirectory: string, cwd: string) => writeWarningAt(`${formatDisplayPath(storeDirectory, cwd)}/`);

const selectionLabel = (preference: DirectoryModelPreference) => `Using ${savedModelLabel(preference)} · thinking ${preference.thinkingLevel}`;

export class DirectoryModelPreferenceService extends Context.Service<DirectoryModelPreferenceService>()(
  "pi-directory-models/preference/service/DirectoryModelPreferenceService",
  {
    make: Effect.fn("DirectoryModelPreferenceService.make")(function* (input: DirectoryModelSessionInput, notify: DirectoryModelNotify) {
      const pi = yield* PiApi;
      const store = yield* DirectoryModelStore;
      const gate = yield* Semaphore.make(1);
      let cachedIdentity: DirectoryIdentity | undefined;
      let ignoredSelection: DirectoryModelPreference | undefined;
      const warned = new Set<string>();

      // Each warning is shown once per session, however many restores and saves raise it.
      const warnOnce = (message: string) =>
        Effect.sync(() => {
          if (warned.has(message)) return;
          warned.add(message);
          notify(message, "warning");
        });

      const identity = Effect.gen(function* () {
        return (cachedIdentity ??= yield* store.identify(input.cwd));
      });
      const currentPreference = Effect.fn("DirectoryModels.currentPreference")(function* (cwd: string) {
        const selected = captureContextModel(input.models);
        if (!selected) return undefined;
        return directoryModelPreference(cwd, selected.provider, selected.id, yield* readThinkingLevel(pi));
      });

      // Restoration may only seed or repair the reviewed file. An interactive selection,
      // on the other hand, explicitly replaces a different preference from another process.
      const synchronize = Effect.fn("DirectoryModels.synchronize")(
        function* (restore: boolean) {
          if (restore && (!input.fresh || input.explicitPreference)) return undefined;
          const resolved = yield* Effect.result(identity);
          if (Result.isFailure(resolved)) return yield* warnOnce(IDENTIFY_WARNING);
          const id = resolved.success;
          const save = (preference: DirectoryModelPreference, document?: JsonObject) =>
            store.write(id, preference, restore ? { ifUnchanged: document } : undefined).pipe(Effect.catch(() => warnOnce(writeWarningAt(shownPath(id)))));
          if (!restore) {
            const live = yield* currentPreference(id.canonicalCwd);
            // Late selection events must not undo a forget or replace a clamped level.
            if (!live || (ignoredSelection && equivalentPreference(ignoredSelection, live))) return undefined;
            ignoredSelection = undefined;
            const saved = yield* store.read(id).pipe(Effect.orElseSucceed(() => undefined));
            return !saved || !equivalentPreference(saved, live) ? yield* save(live) : undefined;
          }
          const loaded = yield* Effect.result(store.read(id));
          if (Result.isFailure(loaded)) return yield* warnOnce(readWarning(loaded.failure.reason, id));
          const saved = loaded.success;
          if (!saved) {
            const live = yield* currentPreference(id.canonicalCwd);
            return live && (yield* save(live));
          }
          if (saved.invalidThinkingLevel) yield* warnOnce(THINKING_LEVEL_WARNING);
          const { preference, changed } = yield* applyHostPreference(pi, input.models, saved);
          const requested = saved.thinkingLevel;
          const label = selectionLabel(preference);
          if (requested !== undefined && requested !== preference.thinkingLevel) {
            ignoredSelection = preference;
            return yield* warnOnce(`${label}\nCouldn't restore ${requested}. It's still saved here\nUse /thinking to save a different level`);
          }
          if (changed) yield* Effect.sync(() => notify(`${label}, saved for this directory`, "info"));
          return requested === undefined ? yield* save(preference, saved.document) : undefined;
        },
        Effect.catch((error) => warnOnce(error.message)),
        (effect) => gate.withPermit(effect),
      );

      const inspect = gate.withPermit(
        Effect.gen(function* () {
          const identified = yield* identity;
          const saved = yield* Effect.result(store.read(identified));
          const model = captureContextModel(input.models);
          const thinking = yield* readThinkingLevel(pi).pipe(Effect.orElseSucceed(() => undefined));
          return { identified, saved, model, thinking };
        }),
      );

      // Never hold the semaphore during confirmation: a newer save must win, not wait.
      const forget = (identified: DirectoryIdentity, document: JsonObject) =>
        gate.withPermit(
          Effect.gen(function* () {
            const live = yield* currentPreference(identified.canonicalCwd).pipe(Effect.orElseSucceed(() => undefined));
            // Suppress delayed selection events at unlink, even if the command is cancelled
            // while the document lock is being released.
            return yield* store.forget(
              identified,
              document,
              Effect.sync(() => {
                ignoredSelection = live;
              }),
            );
          }),
        );

      return { initialize: synchronize(true), remember: synchronize(false), inspect, forget };
    }),
  },
) {}
