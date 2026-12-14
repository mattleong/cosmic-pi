import * as Str from "effect/String";
import { BACKGROUND_TASK_FIELD_BOUNDS } from "../task/bounds.ts";
import type { BackgroundTaskConfig, BackgroundTaskSettingId, BackgroundTaskSettingValue } from "./schema.ts";
import { DEFAULT_BACKGROUND_TASK_CONFIG } from "./schema.ts";

export type SettingIdOf<Value> = {
  readonly [Id in BackgroundTaskSettingId]: BackgroundTaskSettingValue<Id> extends Value ? Id : never;
}[BackgroundTaskSettingId];
export type NumberSettingId = SettingIdOf<number>;

export const NUMBER_BOUNDS = {
  maxRunning: { minimum: 1, maximum: 64 },
  maxRetained: { minimum: 1, maximum: 500 },
  logBufferBytesPerTask: { minimum: 4 * 1024, maximum: 4 * 1024 * 1024 },
  totalLogBufferBytes: { minimum: 4 * 1024, maximum: 32 * 1024 * 1024 },
  stopGraceMs: { minimum: 0, maximum: 30_000 },
  // The tool and result schemas share this cap, so a configured wait always decodes.
  maxWaitSeconds: { minimum: 0, maximum: BACKGROUND_TASK_FIELD_BOUNDS.maxWaitSeconds },
} satisfies {
  readonly [Id in NumberSettingId]: { readonly minimum: number; readonly maximum: number };
};

export function normalizeConfig(value: Partial<BackgroundTaskConfig> = {}): BackgroundTaskConfig {
  const bounded = (id: NumberSettingId) => {
    const { minimum, maximum } = NUMBER_BOUNDS[id];
    const configured = value[id];
    return configured === undefined ? DEFAULT_BACKGROUND_TASK_CONFIG[id] : Math.min(maximum, Math.max(minimum, Math.floor(configured)));
  };
  const perTask = bounded("logBufferBytesPerTask");
  const normalizedConfig: BackgroundTaskConfig = {
    enabled: value.enabled ?? DEFAULT_BACKGROUND_TASK_CONFIG.enabled,
    maxRunning: bounded("maxRunning"),
    maxRetained: bounded("maxRetained"),
    logBufferBytesPerTask: perTask,
    totalLogBufferBytes: Math.max(perTask, bounded("totalLogBufferBytes")),
    stopGraceMs: bounded("stopGraceMs"),
    maxWaitSeconds: bounded("maxWaitSeconds"),
    showFooterStatus: value.showFooterStatus ?? DEFAULT_BACKGROUND_TASK_CONFIG.showFooterStatus,
  };
  const shellPath = value.shellPath && Str.trim(value.shellPath);
  return shellPath ? { ...normalizedConfig, shellPath } : normalizedConfig;
}
