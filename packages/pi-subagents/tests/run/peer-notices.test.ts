import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { peerNoticeText, peerNotifier } from "../../src/run/coordination.ts";
import { invalidRequest } from "../../src/run/errors.ts";
import type { RunRecord } from "../../src/run/internal.ts";
import type { SubagentRunView } from "../../src/run/model.ts";
import { view } from "../fixtures/run-view.ts";
import { backendHandleFixture, runRecordFixture } from "./fixtures/run-context.ts";

const ROLE_VIEWS = {
  "read-only": { writeIntent: "read-only" },
  shared: { writeIntent: "writer", writerWorkspaceMode: "shared-checkout" },
  worktree: { writeIntent: "writer", writerWorkspaceMode: "worktree", workspaceId: "ws-1" },
} as const satisfies Record<string, Partial<SubagentRunView>>;

type Role = keyof typeof ROLE_VIEWS;

/** A fleet whose runs record every peer notice they receive. */
const fleet = Effect.sync(() => {
  const records = new Map<string, RunRecord>();
  const received = new Map<string, Array<string>>();
  const add = (
    id: string,
    role: Role,
    overrides: Partial<SubagentRunView> = {},
  ): Effect.Effect<RunRecord> =>
    Effect.gen(function* () {
      const notices: Array<string> = [];
      received.set(id, notices);
      const handle = yield* backendHandleFixture();
      const record = yield* runRecordFixture({
        view: view({ id, name: id, task: `Task of ${id}`, ...ROLE_VIEWS[role], ...overrides }),
        process: {
          ...handle,
          controls: {
            ...handle.controls,
            notifyPeers: (message) => Effect.sync(() => void notices.push(message)),
          },
        },
      });
      records.set(id, record);
      return record;
    });
  const notify = peerNotifier(records);
  const noticesOf = (id: string) => received.get(id) ?? [];
  const latest = (id: string) => noticesOf(id).at(-1) ?? "";
  return { records, add, notify, noticesOf, latest };
});

const mentions = (text: string, id: string) => Fn.pipe(text, Str.includes(`(${id})`));
const WRITER_RULES = "Shared-checkout writers coordinate by task scope";

describe("workspace coordination notices", () => {
  it.effect("tells read-only and isolated runs nothing about one another", () =>
    Effect.gen(function* () {
      const { add, notify, noticesOf, records } = yield* fleet;
      yield* add("reader-1", "read-only");
      yield* add("reader-2", "read-only");
      yield* add("isolated", "worktree");
      yield* notify;
      expect(noticesOf("reader-1")).toEqual([]);
      expect(noticesOf("reader-2")).toEqual([]);
      expect(noticesOf("isolated")).toEqual([]);
      expect(peerNoticeText(records, "reader-1")).toBeUndefined();
    }),
  );

  it.effect("tells every run in a writer's directory about it, and the writer about each", () =>
    Effect.gen(function* () {
      const { add, notify, latest, noticesOf } = yield* fleet;
      yield* add("reader", "read-only");
      yield* add("isolated", "worktree");
      yield* add("elsewhere", "read-only", { cwd: "/other" });
      yield* add("writer", "shared");
      yield* notify;

      expect(mentions(latest("reader"), "writer")).toBe(true);
      expect(mentions(latest("reader"), "isolated")).toBe(false);
      expect(latest("reader")).not.toContain(WRITER_RULES);
      expect(mentions(latest("isolated"), "writer")).toBe(true);
      expect(latest("isolated")).not.toContain(WRITER_RULES);
      expect(noticesOf("elsewhere")).toEqual([]);

      expect(mentions(latest("writer"), "reader")).toBe(true);
      expect(mentions(latest("writer"), "isolated")).toBe(true);
      expect(mentions(latest("writer"), "elsewhere")).toBe(false);
      expect(latest("writer")).toContain(WRITER_RULES);
    }),
  );

  it.effect("sends a notice only when its text changed for that run", () =>
    Effect.gen(function* () {
      const { add, notify, noticesOf, records } = yield* fleet;
      yield* add("writer-1", "shared");
      yield* add("reader", "read-only");
      // The task prompt carried this notice, so the first peer pass repeats nothing.
      expect(peerNoticeText(records, "writer-1")).toBeDefined();
      expect(peerNoticeText(records, "reader")).toBeDefined();
      yield* notify;
      expect(noticesOf("writer-1")).toEqual([]);
      expect(noticesOf("reader")).toEqual([]);

      const second = yield* add("writer-2", "shared");
      yield* notify;
      yield* notify;
      expect(noticesOf("writer-1")).toHaveLength(1);
      expect(noticesOf("reader")).toHaveLength(1);

      // A peer that only changes state leaves the notice as it was.
      second.view = { ...second.view, state: "waiting_for_parent" };
      yield* notify;
      expect(noticesOf("writer-1")).toHaveLength(1);
      expect(noticesOf("reader")).toHaveLength(1);
    }),
  );

  it.effect("tells a reader once when the last writer near it has finished", () =>
    Effect.gen(function* () {
      const { add, notify, noticesOf, latest } = yield* fleet;
      yield* add("reader", "read-only");
      const writer = yield* add("writer", "shared");
      yield* notify;
      expect(noticesOf("reader")).toHaveLength(1);

      writer.view = { ...writer.view, state: "completed" };
      yield* notify;
      yield* notify;
      expect(noticesOf("reader")).toHaveLength(2);
      expect(mentions(latest("reader"), "writer")).toBe(false);
    }),
  );

  it.effect("sends an undelivered notice again on the next pass", () =>
    Effect.gen(function* () {
      const { add, notify, records } = yield* fleet;
      const reader = yield* add("reader", "read-only");
      const attempts: Array<string> = [];
      let fail = true;
      const handle = yield* backendHandleFixture();
      reader.process = {
        ...handle,
        controls: {
          ...handle.controls,
          notifyPeers: (message) =>
            Effect.suspend(() => {
              attempts.push(message);
              return fail ? Effect.fail(invalidRequest("notice_lost", "Lost.")) : Effect.void;
            }),
        },
      };
      yield* add("writer", "shared");
      expect(records.size).toBe(2);
      yield* notify;
      fail = false;
      yield* notify;
      yield* notify;
      expect(attempts).toHaveLength(2);
    }),
  );
});
