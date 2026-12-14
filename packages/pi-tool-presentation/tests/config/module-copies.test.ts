import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, vi } from "vitest";
import { nextSettingsAdmission, withSettingsCoordinator } from "../../src/config/coordinator";
import { defaultCodePreviewSettings } from "../../src/config/defaults";
import { setCodePreviewSettings } from "../../src/config/state";
import { captureCodePreviewPresentationPolicy, toolTitle, withCodePreviewRenderers } from "../../index";
import { createToolPresentationHarness } from "../../testing";

it.effect("independent module copies order publication and capture the same appearance for lazy draws", () =>
  Effect.gen(function* () {
    const older = nextSettingsAdmission();
    vi.resetModules();
    const copy = yield* Effect.promise(() => import("../../settings"));
    const latest = {
      ...defaultCodePreviewSettings,
      toolCallCollapsedStyle: "preview",
      toolCallTiming: false,
      pathIcons: "off",
      toolCallBackground: "off",
    } as const;
    yield* copy.withSettingsCoordinator(copy.nextSettingsAdmission(), (owner) =>
      Effect.sync(() => {
        owner.publishEdit(["pathIcons"], latest, () => copy.setCodePreviewSettings(latest));
      }),
    );
    yield* withSettingsCoordinator(older, (owner) =>
      Effect.sync(() => {
        expect(owner.isSuperseded(["pathIcons"])).toBe(true);
        owner.publishIfCurrent(defaultCodePreviewSettings, () => setCodePreviewSettings(defaultCodePreviewSettings));
      }),
    );
    const snapshot = captureCodePreviewPresentationPolicy();
    expect(snapshot).toMatchObject({ pathIcons: "off", toolCallTiming: false, toolCallBackground: "off", toolCallCollapsedStyle: "preview" });
    expect(Object.isFrozen(snapshot)).toBe(true);
    const originalTitle = toolTitle("read");
    const row = createToolPresentationHarness(
      withCodePreviewRenderers({ name: "read" }, { renderCall: () => ({ render: () => [toolTitle("read")], invalidate() {} }) }),
    );
    row.call({});
    copy.setCodePreviewSettings({ ...latest, pathIcons: "unicode", toolCallCollapsedStyle: "compact" });
    expect(row.render().join(" ")).toContain(originalTitle);
    expect(row.render().join(" ")).not.toContain(toolTitle("read"));
    expect(captureCodePreviewPresentationPolicy().toolCallCollapsedStyle).toBe("compact");
  }).pipe(Effect.ensuring(Effect.sync(() => setCodePreviewSettings(defaultCodePreviewSettings)))),
);
