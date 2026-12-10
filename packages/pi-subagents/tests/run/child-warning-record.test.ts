import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { yieldUntil } from "pi-cosmic-core/testing";
import type { ChildWarningReport } from "../../src/boundary/child-warning-log.ts";
import type { SubagentProjection } from "../../src/run/model.ts";
import {
  eventBackendRequest,
  eventBackendServiceFixture,
  fakeEventBackendLayer,
  runView,
  withService,
} from "./fixtures/service-harness.ts";

const latest = (projections: ReadonlyArray<SubagentProjection>) => projections.at(-1)?.runs[0];

const contact = (kind: "progress" | "warning" | "question", message: string) =>
  ({
    type: "supervisor_contact",
    assignmentEpoch: 1,
    requestId: `${kind}-${message.length}`,
    kind,
    message,
  }) as const;

describe("child warning record", () => {
  it.effect("keeps each delivered warning with its run's facts, and no other contact", () => {
    const reports: Array<ChildWarningReport> = [];
    const { backend, projections, layer } = eventBackendServiceFixture(fakeEventBackendLayer(), {
      recordChildWarning: (report) => Effect.sync(() => void reports.push(report)),
    });
    return withService(layer, function* (service) {
      const run = yield* service.start(eventBackendRequest({ name: "warned" }));
      const control = backend.controls[0]!;
      control.offer(contact("progress", "Halfway."));
      control.offer(contact("warning", "The credentials file is missing."));
      control.offer(contact("question", "Which branch?"));
      yield* yieldUntil(() => latest(projections)?.state === "waiting_for_parent");

      const view = yield* runView(service, run.id);
      expect(view.childWarning).toBe("The credentials file is missing.");
      expect(reports).toEqual([
        expect.objectContaining({
          runId: run.id,
          model: view.model,
          effort: view.effort,
          writeIntent: view.writeIntent,
          depth: 1,
          cwd: view.cwd,
          warning: "The credentials file is missing.",
        }),
      ]);
    });
  });

  it.effect("delivers the warning when recording it fails", () => {
    const { backend, projections, layer } = eventBackendServiceFixture(fakeEventBackendLayer(), {
      recordChildWarning: () => {
        throw new Error("The record is unavailable.");
      },
    });
    return withService(layer, function* (service) {
      const run = yield* service.start(eventBackendRequest({ name: "warned" }));
      const control = backend.controls[0]!;
      control.offer(contact("warning", "A tool failed without an error."));
      control.offer(contact("progress", "Still working."));
      yield* yieldUntil(() => latest(projections)?.progress === "Still working.");
      expect((yield* runView(service, run.id)).childWarning).toBe(
        "A tool failed without an error.",
      );
    });
  });
});
