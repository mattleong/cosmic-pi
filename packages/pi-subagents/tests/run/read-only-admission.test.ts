import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { InvalidSubagentRequestError } from "../../src/run/errors.ts";
import { getFailedStartRecovery } from "../../src/run/launch.ts";
import {
  fakeWriterLeaseLayer,
  leaseCounts,
  localServiceFixture,
  request,
  runViews,
  withService,
} from "./fixtures/service-harness.ts";

describe("read-only run admission", () => {
  it.effect("refuses a writer started by a read-only run before acquiring anything", () => {
    const counts = leaseCounts();
    const f = localServiceFixture({}, undefined, undefined, fakeWriterLeaseLayer({ counts }));
    return withService(f.layer, function* (service) {
      const reader = yield* service.startSessionOwned(request());
      const denied = yield* service
        .startSessionOwnedFrom(reader.id, request({ writeIntent: "writer" }))
        .pipe(Effect.flip);
      expect(denied).toBeInstanceOf(InvalidSubagentRequestError);
      expect(denied).toMatchObject({ code: "read_only_parent_writer_not_supported" });
      // No run was admitted, so nothing waits on its cleanup.
      expect(getFailedStartRecovery(denied)).toBeUndefined();
      expect(counts.canonicalize).toBe(0);
      expect(counts.acquire).toBe(0);
      expect(yield* runViews(service)).toHaveLength(1);

      // Its read-only starts, and a writer's writers, are unaffected.
      const nestedReader = yield* service.startSessionOwnedFrom(reader.id, request());
      expect(nestedReader).toMatchObject({ parentRunId: reader.id, writeIntent: "read-only" });
      const writer = yield* service.startSessionOwned(request({ writeIntent: "writer" }));
      const nestedWriter = yield* service.startSessionOwnedFrom(
        writer.id,
        request({ writeIntent: "writer" }),
      );
      expect(nestedWriter).toMatchObject({ parentRunId: writer.id, writeIntent: "writer" });
    });
  });
});
