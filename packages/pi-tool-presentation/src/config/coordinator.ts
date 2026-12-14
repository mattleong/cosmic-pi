import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Arr from "effect/Array";
import type { CodePreviewSettings } from "./schema";

type SettingKey = keyof CodePreviewSettings;

export interface SettingsAdmission {
  readonly sequence: number;
}

export interface SettingsCoordinator {
  /** Publishes a load and its resolution baseline unless a later admission already published. */
  readonly publishIfCurrent: (baseline: CodePreviewSettings, publish: () => void) => void;
  /** Whether a later admission already published an edit to one of these keys. */
  readonly isSuperseded: (keys: readonly SettingKey[]) => boolean;
  /**
   * Publishes an edit resolved against the baseline that owns the shared projection: its own when it is the newest publication, otherwise the newest published
   * one, so an overtaken edit cannot restore another session's project context.
   */
  readonly publishEdit: (keys: readonly SettingKey[], baseline: CodePreviewSettings, publish: (baseline: CodePreviewSettings) => void) => void;
}

// The semaphore does not grant permits in admission order, so an earlier edit may run after a
// later one. Edits are ordered per key by admission; publication context follows the newest
// publication instead.
// Pi may evaluate this package separately for each extension. The permit, admission clock,
// publication baseline and per-key watermarks must have the same lifetime as publication.
interface CoordinationState {
  readonly settingsPermit: Semaphore.Semaphore;
  nextAdmission: number;
  latestSuccessfulPublication: number;
  latestPublishedBaseline?: CodePreviewSettings;
  readonly latestKeyEdits: Map<SettingKey, number>;
}

declare global {
  // oxlint-disable-next-line no-var -- a global declaration requires var
  var piCodePreviewsSettingsCoordinator: CoordinationState | undefined;
}

const state: CoordinationState = (globalThis.piCodePreviewsSettingsCoordinator ??= {
  settingsPermit: Semaphore.makeUnsafe(1),
  nextAdmission: 0,
  latestSuccessfulPublication: 0,
  latestKeyEdits: new Map(),
});

export function nextSettingsAdmission(): SettingsAdmission {
  return { sequence: ++state.nextAdmission };
}

export function withSettingsCoordinator<A, E, R>(
  admission: SettingsAdmission,
  use: (coordinator: SettingsCoordinator) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return state.settingsPermit.withPermit(
    Effect.suspend(() => {
      const isCurrent = () => admission.sequence > state.latestSuccessfulPublication;
      const advance = (baseline: CodePreviewSettings) => {
        state.latestSuccessfulPublication = admission.sequence;
        state.latestPublishedBaseline = baseline;
      };
      return use({
        publishIfCurrent: (baseline, publish) => {
          if (!isCurrent()) return;
          publish();
          advance(baseline);
        },
        isSuperseded: (keys) => Arr.some(keys, (key) => (state.latestKeyEdits.get(key) ?? 0) > admission.sequence),
        publishEdit: (keys, baseline, publish) => {
          if (isCurrent()) {
            publish(baseline);
            advance(baseline);
          } else publish(state.latestPublishedBaseline ?? baseline);
          for (const key of keys) state.latestKeyEdits.set(key, Math.max(state.latestKeyEdits.get(key) ?? 0, admission.sequence));
        },
      });
    }),
  );
}

export const flushSettingsCoordinator: Effect.Effect<void> = state.settingsPermit.withPermit(Effect.void);
