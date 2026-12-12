import { routeRequest as request } from "./support/questionnaire.ts";
import { expect } from "vitest";
import { it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { findOrUndefined } from "pi-cosmic-core/array";
import { RESUME_HINT } from "../src/boundary/host-ui.ts";
import { makeActivityFixture as fixture } from "./support/activity.ts";

it.effect(
  "keeps explicit owner ancestry and revokes stale cancellation and overlay capabilities",
  () =>
    Effect.gen(function* () {
      const f = fixture();
      let cancelled = 0;
      let resumed = 0;
      yield* f.activity.observer.admitted(
        "owned",
        request,
        Effect.sync(() => {
          cancelled++;
        }),
      );
      yield* f.activity.observer.presenting("owned");
      const token = f.bridge.activate(() => {
        resumed++;
      });
      f.bridge.markOpened(token);
      f.bridge.markCollapsed(token);
      const stale = f.items()[0]!;
      f.bridge.activate(() => {
        resumed++;
      });
      expect(Exit.isFailure(yield* Effect.exit(f.invoke("owned", "resume", stale.revision)))).toBe(
        true,
      );
      expect(resumed).toBe(0);
      const cancel = f.items()[0]!;
      expect(
        findOrUndefined(cancel.actions ?? [], (action) => action.id === "cancel")?.confirmation,
      ).toBeTruthy();
      yield* f.invoke("owned", "cancel", cancel.revision);
      expect(cancelled).toBe(1);
      f.replace();
      expect(Exit.isFailure(yield* Effect.exit(f.invoke("owned", "cancel", cancel.revision)))).toBe(
        true,
      );
      expect(cancelled).toBe(1);
      f.activity.dispose();
    }),
);

it.effect("dates a failed questionnaire at settlement, not admission or later publication", () =>
  Effect.gen(function* () {
    const f = fixture();
    yield* f.activity.observer.admitted("first", request, Effect.void);
    yield* TestClock.adjust("5 seconds");
    yield* f.activity.observer.settled("first", "failed");
    expect(f.items()[0]).toMatchObject({ status: "failed", endedAt: 5_000, actions: [] });
    yield* TestClock.adjust("10 minutes");
    yield* f.activity.observer.admitted("second", request, Effect.void);
    expect(f.items()[0]?.endedAt).toBe(5_000);
    f.activity.dispose();
  }),
);

it.effect("tells Activity how to resume a hidden questionnaire, and only while it is hidden", () =>
  Effect.gen(function* () {
    const f = fixture();
    yield* f.activity.observer.admitted("hidden", request, Effect.void);
    yield* f.activity.observer.presenting("hidden");
    const token = f.bridge.activate(() => undefined);
    const resumable = () => {
      const [item] = f.items();
      return {
        resumeHint: item?.summary === RESUME_HINT,
        resume: Arr.some(item?.actions ?? [], (action) => action.id === "resume"),
      };
    };
    f.bridge.markOpened(token);
    expect(resumable()).toEqual({ resumeHint: false, resume: false });
    f.bridge.markCollapsed(token);
    expect(resumable()).toEqual({ resumeHint: true, resume: true });
    f.bridge.resume(token);
    expect(resumable()).toEqual({ resumeHint: false, resume: false });
    f.activity.dispose();
  }),
);
