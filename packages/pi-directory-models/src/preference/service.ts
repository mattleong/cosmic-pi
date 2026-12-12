import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type { JsonObject } from "pi-cosmic-core/platform/json-document";
import { PiApi } from "pi-cosmic-core/runtime/pi-api";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import {
  applyHostPreference,
  captureContextModel,
  preferenceFromSelectedModel,
  readThinkingLevel,
  savedModelLabel,
  type DirectoryModelHost,
} from "../boundary/host-model.ts";
import {
  completeSavedPreference,
  equivalentPreference,
  type DirectoryModelPreference,
} from "../config/schema.ts";
import {
  DirectoryModelStore,
  type DirectoryIdentity,
  type DirectoryModelStoreError,
} from "../config/store.ts";

export interface DirectoryModelSessionInput {
  readonly models: DirectoryModelHost;
  readonly cwd: string;
  readonly fresh: boolean;
  readonly explicitPreference: boolean;
}

export type DirectoryModelNotify = (message: string, level: "info" | "warning") => void;

/** The preference file as the user would find it, with the home directory as `~`. */
const shownPath = (identified: DirectoryIdentity) =>
  formatDisplayPath(identified.preferencePath, identified.canonicalCwd);

// Choosing a model or thinking level rewrites the file, so that is every read warning's recovery.
const readWarning = (reason: DirectoryModelStoreError["reason"], identified: DirectoryIdentity) => {
  const path = shownPath(identified);
  const kept = "so Pi kept its current model";
  const replace = "Pick a model with /model to replace it";
  if (reason === "invalid")
    return `The saved model for this directory is invalid, ${kept}\n${replace}, or fix ${path}`;
  if (reason === "foreign")
    return `The saved model file for this directory names another directory, ${kept}\n${replace}, or check ${path}`;
  return `Couldn't read the saved model for this directory, ${kept}\nCheck that ${path} is readable`;
};
const THINKING_LEVEL_WARNING =
  "The thinking level saved for this directory is invalid, so Pi kept its current level\nPick one with /thinking to replace it";
const IDENTIFY_WARNING =
  "Couldn't resolve this directory's path, so its model isn't remembered in this session\nCheck that the directory still exists, then start a session with /new to try again";
const writeWarningAt = (shown: string) =>
  `Couldn't save the model for this directory\nCheck that you can write to ${shown}`;
const writeWarning = (identified: DirectoryIdentity) => writeWarningAt(shownPath(identified));
/**
 * A save that failed before its file was known names the folder that holds every preference file,
 * so it gives the same next step.
 */
export const storeWriteWarning = (storeDirectory: string, cwd: string) =>
  writeWarningAt(`${formatDisplayPath(storeDirectory, cwd)}/`);

/** The muted notice after a restore changed the session: what is in use, and why. */
const restoredNotice = (preference: DirectoryModelPreference) =>
  `Using ${savedModelLabel(preference)} · thinking ${preference.thinkingLevel}, saved for this directory`;

export class DirectoryModelPreferenceService extends Context.Service<DirectoryModelPreferenceService>()(
  "pi-directory-models/preference/service/DirectoryModelPreferenceService",
  {
    make: Effect.fn("DirectoryModelPreferenceService.make")(function* (
      input: DirectoryModelSessionInput,
      notify: DirectoryModelNotify,
    ) {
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

      const recovered = <Value, E>(
        effect: Effect.Effect<Value, E>,
        warning: (error: E) => string,
      ): Effect.Effect<Value | undefined> =>
        effect.pipe(Effect.catch((error) => Effect.as(warnOnce(warning(error)), undefined)));

      const identity = Effect.gen(function* () {
        return (cachedIdentity ??= yield* store.identify(input.cwd));
      });
      const resolve = recovered(identity, () => IDENTIFY_WARNING);

      const currentPreference = (cwd: string, silent = false) => {
        const model = captureContextModel(input.models);
        if (!model) return Effect.undefined;
        const live = preferenceFromSelectedModel(pi, cwd, model);
        return silent
          ? live.pipe(Effect.orElseSucceed(() => undefined))
          : recovered(live, (e) => e.message);
      };

      const save = (
        identified: DirectoryIdentity,
        preference: DirectoryModelPreference,
        condition?: { readonly ifUnchanged: JsonObject | undefined },
      ) =>
        recovered(store.write(identified, preference, condition), () => writeWarning(identified));

      const remember = gate.withPermit(
        Effect.gen(function* () {
          const identified = yield* resolve;
          if (!identified) return;
          const preference = yield* currentPreference(identified.canonicalCwd);
          if (!preference) return;
          // Pi can deliver events late. Only a new live selection may undo a forget
          // or replace a level that Pi clamped during restore.
          if (ignoredSelection && equivalentPreference(ignoredSelection, preference)) return;
          ignoredSelection = undefined;
          // Another process may have changed the document. Only a matching read skips a write.
          const saved = yield* store.read(identified).pipe(Effect.orElseSucceed(() => undefined));
          const stored = saved && completeSavedPreference(saved);
          if (!stored || !equivalentPreference(stored, preference))
            yield* save(identified, preference);
        }),
      );

      const initialize = gate.withPermit(
        Effect.gen(function* () {
          if (!input.fresh || input.explicitPreference) return;
          const identified = yield* resolve;
          if (!identified) return;
          const loaded = yield* store.read(identified).pipe(
            Effect.tapError((error) => warnOnce(readWarning(error.reason, identified))),
            Effect.option,
          );
          if (Option.isNone(loaded)) return;
          const loadedPreference = loaded.value;
          const seedOrRepair = (preference: DirectoryModelPreference) =>
            save(identified, preference, { ifUnchanged: loadedPreference?.document });
          if (!loadedPreference) {
            const current = yield* currentPreference(identified.canonicalCwd);
            if (current) yield* seedOrRepair(current);
            return;
          }
          if (loadedPreference.invalidThinkingLevel) yield* warnOnce(THINKING_LEVEL_WARNING);
          const restored = yield* recovered(
            applyHostPreference(pi, input.models, loadedPreference),
            (error) => error.message,
          );
          if (!restored) return;
          const requested = loadedPreference.thinkingLevel;
          if (requested !== undefined && requested !== restored.preference.thinkingLevel) {
            ignoredSelection = restored.preference;
            yield* warnOnce(
              `Using ${savedModelLabel(ignoredSelection)} · thinking ${ignoredSelection.thinkingLevel}\nCouldn't restore ${requested}. It's still saved here\nUse /thinking to save a different level`,
            );
            return;
          }
          if (restored.changed)
            yield* Effect.sync(() => notify(restoredNotice(restored.preference), "info"));
          if (requested === undefined) yield* seedOrRepair(restored.preference);
        }),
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
            const live = yield* currentPreference(identified.canonicalCwd, true);
            const removed = yield* store.forget(identified, document);
            if (removed) ignoredSelection = live;
            return removed;
          }),
        );

      return { initialize, remember, inspect, forget };
    }),
  },
) {}
