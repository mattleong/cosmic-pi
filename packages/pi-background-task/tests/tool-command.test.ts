import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";
import { formatBytes } from "pi-cosmic-core";
import { formatDuration, formatElapsed } from "pi-cosmic-core/display";
import { BACKGROUND_LOG_BOUNDS } from "../src/task/bounds.ts";
import { InvalidBackgroundCommandError } from "../src/task/errors.ts";
import { LogBuffer, readLogBuffer } from "../src/task/log-buffer.ts";
import { MAX_CONTRACT_LOG_OUTPUT_BYTES } from "../src/tools/contract-schema.ts";
import type { BackgroundTaskServiceContract } from "../src/task/service.ts";
import { backgroundLogLines, type BackgroundTaskToolDetails } from "../src/tools/command.ts";
import {
  prepareBackgroundTaskArguments,
  type BackgroundTaskToolInput,
} from "../src/tools/schema.ts";
import {
  listedTaskIssues,
  projectBackgroundTaskCompactSummary,
} from "../src/ui/compact-summary.ts";
import {
  executeLogs,
  executeWith,
  taskLogSlice,
  taskLogs,
  taskStatus,
  taskStop,
  taskWait,
} from "./support/task-service-double.ts";

const bufferService = (buffer: LogBuffer): Partial<BackgroundTaskServiceContract> => ({
  logs: (request) =>
    Effect.succeed(taskLogs(readLogBuffer("task-0000000001", buffer, "running", request))),
});

// A logs result's text after its header and notice lines, exactly as returned.
const logBody = (text: string, details: Parameters<typeof backgroundLogLines>[1]) => {
  const headerLines =
    1 + Number(details.logs.skipped !== undefined) + Number(details.truncation !== undefined);
  return Arr.join(Str.split(text, "\n").slice(headerLines), "\n");
};

const summarize = (
  args: Partial<BackgroundTaskToolInput>,
  result: { readonly details: unknown } | undefined,
) => projectBackgroundTaskCompactSummary({ phase: "settled", args, result, isError: false });

describe("shared background task command", () => {
  it.effect("pages forward through retained output without losing or repeating any of it", () =>
    Effect.gen(function* () {
      const buffer = new LogBuffer();
      const lines = Array.from(
        { length: 3_000 },
        (_, index) => `line ${index + 1} ${Fn.pipe("x", Str.repeat(30))}`,
      );
      for (let index = 0; index < lines.length; index += 500)
        buffer.append(
          "stdout",
          `${Arr.join(lines.slice(index, index + 500), "\n")}\n`,
          index,
          1 << 22,
        );
      const service = bufferService(buffer);
      const pages: string[] = [];
      let cursor = 0;
      for (let page = 0; page < 20; page++) {
        const result = yield* executeLogs(
          { action: "logs", id: "task-0000000001", afterCursor: cursor },
          service,
        );
        expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
        const next = result.details.logs.nextCursor;
        expect(Str.split(result.text, "\n")[0]).toContain(`cursor=${next} `);
        pages.push(logBody(result.text, result.details));
        if (next === buffer.latestCursor) {
          expect(result.details).not.toHaveProperty("truncation");
          break;
        }
        expect(next).toBeGreaterThan(cursor);
        expect(result.details.truncation).toMatchObject({
          omitted: "later",
          resumeAfterCursor: next,
        });
        cursor = next;
      }
      expect(pages.length).toBeGreaterThan(1);
      expect(Arr.join(pages, "")).toBe(`${Arr.join(lines, "\n")}\n`);

      const { contract } = yield* executeWith(
        { action: "logs", id: "task-0000000001", afterCursor: 0 },
        service,
      );
      expect(contract).toMatchObject({
        output: `${Arr.join(lines, "\n")}\n`,
        truncated: false,
        nextCursor: buffer.latestCursor,
      });
    }),
  );

  it.effect("pages structured output the same way within its own larger bound", () =>
    Effect.gen(function* () {
      const buffer = new LogBuffer();
      const chunk = `${Fn.pipe("z", Str.repeat(3_999))}\n`;
      for (let index = 0; index < 400; index++) buffer.append("stdout", chunk, index, 1 << 22);
      const service = bufferService(buffer);
      const outputs: string[] = [];
      let cursor = 0;
      for (let page = 0; page < 5 && cursor < buffer.latestCursor; page++) {
        const { contract } = yield* executeLogs(
          { action: "logs", id: "task-0000000001", afterCursor: cursor },
          service,
        );
        expect(Buffer.byteLength(contract.output)).toBeLessThanOrEqual(
          MAX_CONTRACT_LOG_OUTPUT_BYTES,
        );
        expect(contract.truncated).toBe(contract.nextCursor < buffer.latestCursor);
        outputs.push(contract.output);
        cursor = contract.nextCursor;
      }
      expect(outputs).toHaveLength(2);
      expect(Arr.join(outputs, "")).toBe(Fn.pipe(chunk, Str.repeat(400)));
    }),
  );

  it.effect("says how much earlier output a tail read leaves out and where to read it", () =>
    Effect.gen(function* () {
      const buffer = new LogBuffer();
      const lines = Array.from({ length: 300 }, (_, index) => `line ${index + 1}`);
      buffer.append("stdout", `${Arr.join(lines, "\n")}\n`, 0, 1 << 20);
      const result = yield* executeLogs(
        { action: "logs", id: "task-0000000001" },
        bufferService(buffer),
      );
      const [header, notice] = Str.split(result.text, "\n");
      expect(header).toBe(
        `[task-0000000001 state=running cursor=${buffer.latestCursor} earliest=0]`,
      );
      const omitted = Buffer.byteLength(`${Arr.join(lines.slice(0, 100), "\n")}\n`);
      expect(result.details.truncation).toEqual({
        omitted: "earlier",
        omittedBytes: omitted,
        resumeAfterCursor: 0,
      });
      expect(notice).toContain(formatBytes(omitted));
      expect(logBody(result.text, result.details)).toBe(`${Arr.join(lines.slice(100), "\n")}\n`);
      expect(backgroundLogLines(result.text, result.details)).toEqual(lines.slice(100));
      // The structured result leaves out the same earlier output, and says so.
      expect(result.contract).toMatchObject({
        output: `${Arr.join(lines.slice(100), "\n")}\n`,
        truncated: true,
      });

      const all = yield* executeWith(
        { action: "logs", id: "task-0000000001", afterCursor: 0 },
        bufferService(buffer),
      );
      expect(all.details).not.toHaveProperty("truncation");
      expect(all.contract).toMatchObject({
        output: `${Arr.join(lines, "\n")}\n`,
        truncated: false,
      });
    }),
  );

  it.effect("tells discarded output, which is gone, apart from output left for the next page", () =>
    Effect.gen(function* () {
      const buffer = new LogBuffer();
      for (let index = 0; index < 8; index++)
        buffer.append("stdout", `${Fn.pipe(String(index), Str.repeat(3_000))}\n`, index, 4 * 3_097);
      const result = yield* executeLogs(
        { action: "logs", id: "task-0000000001", afterCursor: 0 },
        bufferService(buffer),
        8_000,
      );
      expect(result.details).toMatchObject({
        logs: { nextCursor: 6, earliestAvailableCursor: 4, droppedBytes: 4 * 3_001 },
        truncation: { omitted: "later", omittedBytes: 2 * 3_001, resumeAfterCursor: 6 },
      });
      // Each loss has its own line: what was discarded, then what the next page holds.
      const [header, loss, notice] = Str.split(result.text, "\n");
      expect(header).toBe("[task-0000000001 state=running cursor=6 earliest=4]");
      expect(loss).toContain(formatBytes(4 * 3_001));
      expect(loss).not.toContain(formatBytes(2 * 3_001));
      expect(notice).toContain(formatBytes(2 * 3_001));
      expect(notice).not.toContain(formatBytes(4 * 3_001));
      expect(logBody(result.text, result.details)).toBe(
        `${Fn.pipe("4", Str.repeat(3_000))}\n${Fn.pipe("5", Str.repeat(3_000))}\n`,
      );
    }),
  );

  it.effect("says output cannot be recovered only when this read missed some", () =>
    Effect.gen(function* () {
      // Each line is its own 1,000-byte event, and the budget keeps the newest three.
      const lines = Arr.map([1, 2, 3, 4, 5, 6], (index) => Fn.pipe(String(index), Str.repeat(999)));
      const buffer = new LogBuffer();
      for (const [index, line] of lines.entries())
        buffer.append("stdout", `${line}\n`, index, 3 * 1_096);
      const service = bufferService(buffer);
      const read = (window: { readonly afterCursor?: number; readonly tailLines?: number }) =>
        Effect.gen(function* () {
          const args = { action: "logs", id: "task-0000000001", ...window } as const;
          const result = yield* executeLogs(args, service);
          return { ...result, issues: summarize(args, result)?.issues ?? [] };
        });

      for (const window of [{ afterCursor: 3 }, { afterCursor: 5 }, { tailLines: 3 }]) {
        const result = yield* read(window);
        expect(result.details.logs).toMatchObject({ droppedBytes: 3_000 });
        expect(result.details.logs).not.toHaveProperty("skipped");
        expect(result.contract).toMatchObject({ droppedBytes: 3_000, skippedBytes: 0 });
        expect(result.text).not.toContain(formatBytes(3_000));
        expect(result.issues).toEqual([]);
      }

      const behind = yield* read({ afterCursor: 1 });
      expect(behind.details.logs.skipped).toEqual({ bytes: 2_000 });
      expect(behind.contract).toMatchObject({ skippedBytes: 2_000 });
      expect(Str.split(behind.text, "\n")[1]).toContain(formatBytes(2_000));
      expect(backgroundLogLines(behind.text, behind.details)).toEqual(lines.slice(3));
      expect(Arr.map(behind.issues, (issue) => issue.severity)).toEqual(["warning"]);

      const tail = yield* read({ tailLines: 10 });
      expect(tail.contract).toMatchObject({ skippedBytes: 3_000 });
      expect(Str.split(tail.text, "\n")[1]).toContain(formatBytes(3_000));
      expect(backgroundLogLines(tail.text, tail.details)).toEqual(lines.slice(3));
    }),
  );

  it.effect("reports each discarded byte once across a chain of paged reads", () =>
    Effect.gen(function* () {
      // 3,000-byte lines with 100 bytes lost before every tenth outgrow a text and a structured page.
      const buffer = new LogBuffer();
      let lost = 0;
      for (let index = 1; index <= 400; index++) {
        const gap = index % 10 === 0 ? 100 : 0;
        lost += gap;
        buffer
          .addDropped(gap)
          .append("stdout", `${Fn.pipe("x", Str.repeat(2_999))}\n`, index, 1 << 22);
      }
      const service = bufferService(buffer);
      const read = (afterCursor: number) =>
        executeLogs({ action: "logs", id: "task-0000000001", afterCursor }, service);

      const textPages: number[] = [];
      for (let cursor = 0; cursor < buffer.latestCursor; ) {
        const { details } = yield* read(cursor);
        textPages.push(details.logs.skipped?.bytes ?? 0);
        cursor = details.logs.nextCursor;
      }
      expect(textPages.length).toBeGreaterThan(2);
      expect(Arr.reduce(textPages, 0, (sum, bytes) => sum + bytes)).toBe(lost);

      const structuredPages: number[] = [];
      for (let cursor = 0; cursor < buffer.latestCursor; ) {
        const { contract } = yield* read(cursor);
        expect(contract.skippedBytesIsLowerBound).toBe(false);
        structuredPages.push(contract.skippedBytes);
        cursor = contract.nextCursor;
      }
      expect(structuredPages.length).toBe(2);
      expect(Arr.reduce(structuredPages, 0, (sum, bytes) => sum + bytes)).toBe(lost);
    }),
  );

  it.effect("marks what it reports for a cursor far behind the retained output as a minimum", () =>
    Effect.gen(function* () {
      const buffer = new LogBuffer();
      for (let index = 0; index <= 5_000; index++)
        buffer.append("stdout", "abc\n", index, BACKGROUND_LOG_BOUNDS.eventOverheadBytes + 4);
      const { contract, text } = yield* executeLogs(
        { action: "logs", id: "task-0000000001", afterCursor: 1 },
        bufferService(buffer),
      );
      expect(contract.skippedBytesIsLowerBound).toBe(true);
      expect(contract.skippedBytes).toBeGreaterThan(0);
      expect(Str.split(text, "\n")[1]).toMatch(/at least/iu);
    }),
  );

  it.effect("tells a wait's missed output apart from output its task evicted earlier", () =>
    Effect.gen(function* () {
      const task = taskStatus({ id: "task-0000000001", state: "running", droppedLogBytes: 9_000 });
      const wait = (fields: Parameters<typeof taskWait>[2]) =>
        executeWith(
          { action: "wait", id: task.id, until: "output", contains: "ready", afterCursor: 3 },
          { wait: () => Effect.succeed(taskWait(task, "timeout", fields)) },
        );
      const evicted = yield* wait({ droppedBytes: 9_000, earliestAvailableCursor: 2 });
      expect(evicted.text).not.toContain(formatBytes(9_000));
      expect(evicted.contract).toMatchObject({ droppedBytes: 9_000, skippedBytes: 0 });

      const missed = yield* wait({
        droppedBytes: 9_000,
        earliestAvailableCursor: 7,
        skipped: { bytes: 4_000 },
      });
      expect(missed.text).toContain(formatBytes(4_000));
      expect(missed.contract).toMatchObject({ droppedBytes: 9_000, skippedBytes: 4_000 });
    }),
  );

  it.effect("labels every stderr line and never lets streams share a line", () =>
    Effect.gen(function* () {
      const buffer = new LogBuffer();
      for (const [stream, text] of [
        ["stdout", "building "],
        ["stderr", "warn: a\nwarn: b\nErr"],
        ["stderr", "or: boom\n"],
        ["stdout", "done\n"],
      ] as const)
        buffer.append(stream, text, 0, 1 << 20);
      const service = bufferService(buffer);
      const expected =
        "building \n[stderr] warn: a\n[stderr] warn: b\n[stderr] Error: boom\ndone\n";
      const result = yield* executeLogs(
        { action: "logs", id: "task-0000000001", afterCursor: 0 },
        service,
      );
      expect(logBody(result.text, result.details)).toBe(expected);
      expect(result.contract).toMatchObject({ output: expected });
      expect(backgroundLogLines(result.text, result.details)).toEqual(
        Str.split(Fn.pipe(expected, Str.slice(0, -1)), "\n"),
      );
    }),
  );

  it.effect("cuts only an event larger than a whole result, and says so", () =>
    Effect.gen(function* () {
      const text = Fn.pipe("y", Str.repeat(2_000));
      const slice = taskLogSlice("task-0000000001", "running", [{ stream: "stdout", text }]);
      const result = yield* executeLogs(
        { action: "logs", id: "task-0000000001" },
        { logs: () => Effect.succeed(slice) },
        700,
      );
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(700);
      const shown = logBody(result.text, result.details);
      expect(result.details.truncation?.cutBytes).toBe(text.length - Buffer.byteLength(shown));
      // A tail read keeps the newest part of the event.
      expect(shown.length).toBeGreaterThan(0);
      expect(Fn.pipe(text, Str.endsWith(shown))).toBe(true);
    }),
  );

  it.effect("names the task whose logs were read", () =>
    Effect.gen(function* () {
      // The identity comes with the slice, so no separate status read can race it.
      const subject = (task: NonNullable<Parameters<typeof taskLogs>[1]>) =>
        executeWith(
          { action: "logs", id: "bg-1" },
          { logs: () => Effect.succeed(taskLogSlice("bg-1", "exited", [], { task })) },
        ).pipe(Effect.map((result) => summarize({ action: "logs", id: "bg-1" }, result)?.subject));
      expect(yield* subject({ name: "api server", command: "pnpm dev" })).toBe("api server");
      expect(yield* subject({ command: "pnpm build" })).toBe("pnpm build");
    }),
  );

  it.effect("keeps a failed task's cause in details, independent of the result text", () =>
    Effect.gen(function* () {
      const cause = "FAIL tests/auth.test.ts > adds";
      const failed = taskStatus({
        id: "bg-2",
        name: "tests",
        state: "failed",
        endedAt: 2,
        exitCode: 1,
        logCursor: 3,
        failureCause: cause,
      });
      const running = taskStatus({ id: "bg-3", name: "tests", state: "running", logCursor: 3 });
      const service = {
        status: () => Effect.succeed(failed),
        list: () => Effect.succeed([running, failed]),
      };
      // A listing shows each task's failure beneath that task, and a status, which only looks,
      // shows it expanded; neither makes it the call's own problem.
      const errorMessages = (
        args: Partial<BackgroundTaskToolInput>,
        details: BackgroundTaskToolDetails,
      ) =>
        Arr.map(
          details.action === "list"
            ? Arr.flatMap(details.tasks, listedTaskIssues)
            : (summarize(args, { details })?.issues ?? []),
          (issue) => issue.message,
        );
      for (const input of [{ action: "status", id: "bg-2" }, { action: "list" }] as const) {
        const result = yield* executeWith(input, service);
        expect(result.text).toContain(cause);
        const snapshots =
          "snapshot" in result.details
            ? [result.details.snapshot]
            : "tasks" in result.details
              ? result.details.tasks
              : [];
        expect(snapshots).toContainEqual(failed);
        const messages = errorMessages(input, result.details);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toContain(cause);
      }
      // A cut or hook-rewritten text must not change the cause the row shows.
      const cut = yield* executeWith({ action: "status", id: "bg-2" }, service, {
        maxTextBytes: 30,
      });
      expect(cut.text).not.toContain(cause);
      expect(errorMessages({ action: "status", id: "bg-2" }, cut.details)[0]).toContain(cause);
    }),
  );

  it.effect("redacts and bounds the cause it stores in details", () =>
    Effect.gen(function* () {
      const failed = taskStatus({
        id: "bg-2",
        state: "failed",
        endedAt: 2,
        exitCode: 1,
        failureCause: `FAIL token=cause-secret \u001b[31m${Fn.pipe("x", Str.repeat(5_000))}`,
      });
      const result = yield* executeWith(
        { action: "status", id: "bg-2" },
        { status: () => Effect.succeed(failed) },
      );
      const stored = "snapshot" in result.details ? result.details.snapshot.failureCause : "";
      expect(stored).toMatch(/^FAIL token=/u);
      expect(stored).not.toContain("cause-secret");
      expect(stored).not.toContain("\u001b");
      expect(stored?.length).toBeLessThanOrEqual(2_048);
      expect(result.text).not.toContain("cause-secret");
    }),
  );
});

const recordingService = () => {
  const calls: string[] = [];
  const requests: unknown[] = [];
  const record =
    <A>(method: string, value: A) =>
    (...args: ReadonlyArray<unknown>) => {
      calls.push(method);
      requests.push(...args);
      return Effect.succeed(value);
    };
  const running = taskStatus({ id: "task-0000000001", state: "running" });
  const service: Partial<BackgroundTaskServiceContract> = {
    start: record("start", running),
    list: record("list", [running]),
    status: record("status", running),
    logs: record("logs", taskLogSlice("task-0000000001", "running", [])),
    wait: record("wait", taskWait(running, "timeout")),
    stop: record("stop", taskStop({ ...running, state: "stopped" as const, endedAt: 2 })),
    stopAll: record("stopAll", [running]),
    clear: Effect.sync(() => {
      calls.push("clear");
      return 0;
    }),
  };
  return { calls, requests, service };
};

describe("background task action parameters", () => {
  it.effect("rejects fields the action does not use before touching any task", () =>
    Effect.gen(function* () {
      const rejected: ReadonlyArray<readonly [BackgroundTaskToolInput, ReadonlyArray<string>]> = [
        [{ action: "stop_all", id: "task-0000000001" }, ["id"]],
        [{ action: "clear", id: "task-0000000001" }, ["id"]],
        [{ action: "clear", force: true }, ["force"]],
        [
          { action: "wait", id: "task-0000000001", until: "exit", timeoutSeconds: 600 },
          ["timeoutSeconds"],
        ],
        [
          { action: "logs", id: "task-0000000001", until: "output", contains: "ready" },
          ["until", "contains"],
        ],
        [{ action: "list", state: "active", id: "task-0000000001" }, ["id"]],
        [{ action: "status", id: "task-0000000001", force: true }, ["force"]],
        [{ action: "start", command: "pnpm dev", waitSeconds: 5 }, ["waitSeconds"]],
        [{ action: "status", id: "task-0000000001", notify: "exit" }, ["notify"]],
        [{ action: "logs", id: "task-0000000001", afterCursor: 3, tailLines: 20 }, ["afterCursor"]],
      ];
      for (const [input, fields] of rejected) {
        const { calls, service } = recordingService();
        const error = yield* Effect.flip(executeWith(input, service));
        expect(calls, input.action).toEqual([]);
        expect(error).toBeInstanceOf(InvalidBackgroundCommandError);
        for (const name of [input.action, ...fields]) expect(error.message).toContain(name);
      }
    }),
  );

  it.effect("accepts every field an action uses", () =>
    Effect.gen(function* () {
      const accepted: ReadonlyArray<BackgroundTaskToolInput> = [
        { action: "start", command: "pnpm dev", cwd: ".", name: "dev", timeoutSeconds: 60 },
        { action: "start", command: "pnpm test", notify: "failure" },
        { action: "list", state: "completed" },
        { action: "status", id: "task-0000000001" },
        { action: "logs", id: "task-0000000001", afterCursor: 2, waitSeconds: 5 },
        { action: "logs", id: "task-0000000001", tailLines: 20 },
        {
          action: "wait",
          id: "task-0000000001",
          until: "output",
          contains: "ready",
          afterCursor: 2,
        },
        { action: "wait", id: "task-0000000001", until: "output", contains: ["ready", "failed"] },
        { action: "wait", id: "task-0000000001", until: "exit", waitSeconds: 10 },
        { action: "stop", id: "task-0000000001", force: true },
        { action: "stop_all", force: true },
        { action: "clear" },
      ];
      for (const input of accepted) {
        const { calls, service } = recordingService();
        yield* executeWith(input, service);
        expect(calls.length, input.action).toBeGreaterThan(0);
      }
    }),
  );
});

describe("background task argument leniency", () => {
  it.effect("ignores placeholders in fields the action does not use", () =>
    Effect.gen(function* () {
      // Each call reaches the service with only the arguments its action uses.
      const lenient: ReadonlyArray<readonly [BackgroundTaskToolInput, ReadonlyArray<unknown>]> = [
        [{ action: "stop_all", id: "", force: false, tailLines: 0 }, [false, "agent"]],
        [{ action: "clear", id: " ", force: false, waitSeconds: 0, command: "" }, []],
        [
          { action: "start", command: "pnpm dev", afterCursor: 0, waitSeconds: 0, force: false },
          [{ command: "pnpm dev", cwd: "/" }],
        ],
        [
          {
            action: "wait",
            id: "task-0000000001",
            until: "exit",
            contains: "",
            afterCursor: 0,
            cwd: "",
          },
          [{ id: "task-0000000001", until: "exit" }],
        ],
        [
          { action: "wait", id: "task-0000000001", until: "exit", contains: [" ", ""] },
          [{ id: "task-0000000001", until: "exit" }],
        ],
        [
          { action: "wait", id: "task-0000000001", until: "output", contains: ["ready", ""] },
          [{ id: "task-0000000001", until: "output", contains: ["ready"] }],
        ],
        [
          {
            action: "logs",
            id: "task-0000000001",
            afterCursor: 3,
            tailLines: 0,
            timeoutSeconds: 0,
          },
          [{ id: "task-0000000001", afterCursor: 3 }],
        ],
      ];
      for (const [input, expected] of lenient) {
        const { calls, requests, service } = recordingService();
        yield* executeWith(input, service);
        expect(calls, input.action).toHaveLength(1);
        expect(requests, input.action).toEqual(expected);
      }
    }),
  );

  it("drops null and blank optional arguments before validation", () => {
    expect(
      prepareBackgroundTaskArguments({
        action: "stop_all",
        id: null,
        name: "  ",
        cwd: "",
        force: false,
      }),
    ).toEqual({ action: "stop_all", force: false });
    expect(
      prepareBackgroundTaskArguments({ action: "start", command: "make", contains: "" }),
    ).toEqual({ action: "start", command: "make" });
  });

  it("keeps whitespace-only text to match in contains", () => {
    for (const contains of [" ", "\n"])
      expect(
        prepareBackgroundTaskArguments({
          action: "wait",
          id: "task-0000000001",
          until: "output",
          contains,
        }),
      ).toEqual({ action: "wait", id: "task-0000000001", until: "output", contains });
  });

  it("accepts contains as one text or a few alternatives", () => {
    const wait = { action: "wait", id: "task-0000000001", until: "output" } as const;
    for (const contains of ["ready", ["ready", " ", "failed"]])
      expect(prepareBackgroundTaskArguments({ ...wait, contains })).toEqual({ ...wait, contains });
    expect(() =>
      prepareBackgroundTaskArguments({
        ...wait,
        contains: Array.from({ length: 9 }, (_, index) => `ready ${index}`),
      }),
    ).toThrow(/contains/u);
  });
});

describe("background task results", () => {
  it.effect("reports the applied wait limit and whether the setting capped it", () =>
    Effect.gen(function* () {
      const running = taskStatus({ id: "task-0000000001", state: "running" });
      const waitFor = (waitSeconds: number | undefined, appliedWaitSeconds: number) =>
        executeWith(
          {
            action: "wait",
            id: "task-0000000001",
            until: "exit",
            ...(waitSeconds !== undefined && { waitSeconds }),
          },
          { wait: () => Effect.succeed(taskWait(running, "timeout", { appliedWaitSeconds })) },
        );
      const capped = yield* waitFor(120, 30);
      const exact = yield* waitFor(10, 10);
      const defaulted = yield* waitFor(undefined, 30);
      expect(capped.contract).toMatchObject({ action: "wait", appliedWaitSeconds: 30 });
      expect(exact.contract).toMatchObject({ action: "wait", appliedWaitSeconds: 10 });
      expect(capped.details).toMatchObject({ appliedWaitSeconds: 30 });
      expect(capped.text).toContain("30");
      expect(capped.text).toContain("120");
      expect(exact.text).toContain("10");
      expect(defaulted.text).not.toBe(capped.text);
      expect(defaulted.text).toContain("30");
    }),
  );

  it.effect("tells how long a task has run and how long until its timeout ends it", () =>
    Effect.gen(function* () {
      const startedAt = 60_000;
      const elapsed = 4 * 60_000 + 12_000;
      yield* TestClock.setTime(startedAt + elapsed);
      const running = taskStatus({
        id: "task-0000000001",
        state: "running",
        startedAt,
        timeoutSeconds: 300,
      });
      const untimed = taskStatus({ id: "task-0000000002", state: "running", startedAt });
      const finished = taskStatus({
        id: "task-0000000003",
        state: "exited",
        exitCode: 0,
        startedAt,
        endedAt: startedAt + 63_000,
        timeoutSeconds: 300,
      });
      const ranFor = formatElapsed(elapsed);
      const remaining = formatElapsed(300_000 - elapsed);
      const ran = formatDuration(63_000);

      const status = yield* executeWith(
        { action: "status", id: running.id },
        { status: () => Effect.succeed(running) },
      );
      expect(status.text).toContain(ranFor);
      expect(status.text).toContain(remaining);
      expect(status.contract).toMatchObject({ task: { startedAt, timeoutSeconds: 300 } });

      const listed = yield* executeWith(
        { action: "list" },
        { list: () => Effect.succeed([running, untimed, finished]) },
      );
      const [runningLine, untimedLine, finishedLine] = Str.split(listed.text, "\n");
      expect(runningLine).toContain(ranFor);
      expect(runningLine).toContain(remaining);
      expect(untimedLine).toContain(ranFor);
      expect(untimedLine).not.toContain(remaining);
      expect(finishedLine).toContain(ran);
      expect(finishedLine).not.toContain(remaining);

      const waited = yield* executeWith(
        { action: "wait", id: running.id, until: "exit" },
        { wait: () => Effect.succeed(taskWait(running, "timeout")) },
      );
      const [header] = Str.split(waited.text, "\n");
      expect(header).toContain(ranFor);
      expect(header).toContain(remaining);

      // The remaining time counts down with the clock.
      yield* TestClock.adjust("30 seconds");
      const later = yield* executeWith(
        { action: "status", id: running.id },
        { status: () => Effect.succeed(running) },
      );
      expect(later.text).toContain(formatElapsed(elapsed + 30_000));
      expect(later.text).toContain(formatElapsed(300_000 - elapsed - 30_000));
    }),
  );

  it.effect("reports what an output wait found with the task's recent output", () =>
    Effect.gen(function* () {
      const running = taskStatus({ id: "task-0000000001", state: "running", logCursor: 2 });
      const requests: Array<Parameters<BackgroundTaskServiceContract["wait"]>[0]> = [];
      const found = {
        matchCursor: 1,
        matchedText: "ready in",
        matchedLine: "VITE ready in 312 ms",
        recent: taskLogSlice(running.id, "running", [
          { stream: "stdout", text: "  VITE ready in 312 ms\n" },
          { stream: "stdout", text: "  Local: http://localhost:5173/\n" },
        ]),
      };
      const result = yield* executeWith(
        { action: "wait", id: running.id, until: "output", contains: ["error", "ready in"] },
        {
          wait: (request) => {
            requests.push(request);
            return Effect.succeed(taskWait(running, "matched", found));
          },
        },
      );
      expect(requests).toMatchObject([{ contains: ["error", "ready in"] }]);
      for (const text of ["VITE ready in 312 ms", "http://localhost:5173/"])
        expect(result.text).toContain(text);
      const reported = { matchedText: "ready in", matchedLine: "VITE ready in 312 ms" };
      expect(result.details).toMatchObject({ action: "wait", wait: reported });
      expect(result.contract).toMatchObject({ action: "wait", ...reported });
      if (result.details.action !== "wait" || result.contract.action !== "wait")
        throw new Error("wait returned another action");
      for (const tail of [result.details.wait.tail, result.contract.tail])
        expect(tail).toContain("Local: http://localhost:5173/");
    }),
  );

  it.effect("says when an output wait ended because its task finished first", () =>
    Effect.gen(function* () {
      const failed = taskStatus({
        id: "task-0000000001",
        state: "failed",
        endedAt: 2,
        exitCode: 1,
      });
      const args = { action: "wait", id: failed.id, until: "output", contains: "ready" } as const;
      const result = yield* executeWith(args, {
        wait: () =>
          Effect.succeed(
            taskWait(failed, "completed", {
              recent: taskLogSlice(failed.id, "failed", [
                { stream: "stderr", text: "Error: port in use\n" },
              ]),
            }),
          ),
      });
      expect(result.text).toContain("Error: port in use");
      expect(result.contract).toMatchObject({ outcome: "completed", task: { exitCode: 1 } });
      expect(result.contract).not.toHaveProperty("matchedText");
      const issues = summarize(args, result)?.issues ?? [];
      expect(Arr.map(issues, (issue) => issue.code)).toContain("task-0000000001:output-missing");
    }),
  );

  it.effect("does not report stopping a task that had already finished", () =>
    Effect.gen(function* () {
      // A task can finish after a status read but before its stop lands; only the stop knows.
      const finished = taskStatus({
        id: "task-0000000001",
        state: "exited",
        endedAt: 2,
        exitCode: 0,
      });
      const running = taskStatus({ id: "task-0000000002", state: "running" });
      const stopped = { ...running, state: "stopped" as const, endedAt: 3, signal: "SIGTERM" };
      const noop = yield* executeWith(
        { action: "stop", id: "task-0000000001" },
        { stop: () => Effect.succeed(taskStop(finished, true)) },
      );
      const real = yield* executeWith(
        { action: "stop", id: "task-0000000002" },
        { stop: () => Effect.succeed(taskStop(stopped)) },
      );
      expect(noop.details).toMatchObject({ action: "stop", alreadyFinished: true });
      expect(real.details).toMatchObject({ action: "stop", alreadyFinished: false });
      expect(noop.contract).toMatchObject({
        action: "stop",
        alreadyFinished: true,
        task: { state: "exited" },
      });
      expect(real.contract).toMatchObject({ action: "stop", alreadyFinished: false });
      expect(Str.split(noop.text, " ")[0]).not.toBe(Str.split(real.text, " ")[0]);
      expect(summarize({ action: "stop", id: "task-0000000001" }, noop)?.outcome).toBe("returned");
      expect(summarize({ action: "stop", id: "task-0000000002" }, real)?.outcome).toBe("success");
    }),
  );

  it.effect("starts the command exactly as submitted and rejects a blank one", () =>
    Effect.gen(function* () {
      const submitted: string[] = [];
      const start: BackgroundTaskServiceContract["start"] = (request) => {
        submitted.push(request.command);
        return Effect.succeed(taskStatus({ id: "task-0000000001", state: "running", ...request }));
      };
      const command = "printf '<%s>\\n' 'trailing'\\ ";
      const result = yield* executeWith({ action: "start", command, name: "  echo  " }, { start });
      expect(submitted).toEqual([command]);
      expect(result.details).toMatchObject({ snapshot: { command, name: "echo" } });

      const blank = yield* Effect.flip(
        executeWith({ action: "start", command: " \t\n" }, { start }),
      );
      expect(blank).toBeInstanceOf(InvalidBackgroundCommandError);
      expect(submitted).toEqual([command]);
    }),
  );
});
