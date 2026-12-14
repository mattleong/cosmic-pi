import { expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { vi } from "vitest";
import { nodeFsPromises, nodePath } from "../src/platform/node-builtins.ts";
import { makePiSessionRuntimeSlot } from "../src/runtime/session-runtime.ts";
import { makePiManagedRuntime, piHostFileLoggerLayer } from "../src/runtime/runtime.ts";
import { scopedSpy, silencedConsole } from "./support/spies.ts";
import { temporaryDirectory } from "../testing.ts";

const fs = nodeFsPromises;
const logDirectory = temporaryDirectory("cosmic-host-log-");

const logThrough = (agentDirectory: () => string, message: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const layer = piHostFileLoggerLayer({ agentDirectory, packageName: "pi-test" });
      const context = yield* Layer.build(layer);
      yield* Effect.logWarning(message).pipe(Effect.provide(context));
    }),
  );

const existingLog = (contents: string) =>
  Effect.gen(function* () {
    const directory = yield* logDirectory;
    const logPath = nodePath.join(directory, "logs", "pi-test.jsonl");
    yield* Effect.promise(() => fs.mkdir(nodePath.join(directory, "logs"), { recursive: true }));
    yield* Effect.promise(() => fs.writeFile(logPath, contents));
    return { directory, logPath };
  });

it.effect("leaves idle logging off the filesystem and clock through disposal", () =>
  Effect.gen(function* () {
    const directory = yield* logDirectory;
    const clock = yield* Clock.Clock;
    const sleep = yield* scopedSpy(() => vi.spyOn(clock, "sleep"));
    let resolved = false;
    const layer = piHostFileLoggerLayer({
      agentDirectory: () => {
        resolved = true;
        return directory;
      },
      packageName: "pi-test",
    });
    yield* Effect.yieldNow.pipe(Effect.provide(layer));
    expect(resolved).toBe(false);
    expect(sleep).not.toHaveBeenCalled();
    expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual([]);
  }),
);

it.live("records a bounded disposal diagnostic after a failed finalizer without exposing its cause", () =>
  Effect.gen(function* () {
    const directory = yield* logDirectory;
    const secret = "sk-private-failing-finalizer";
    const layer = Layer.effectDiscard(Effect.addFinalizer(() => Effect.die(new Error(secret))));
    const slot = makePiSessionRuntimeSlot<void, never>({
      makeRuntime: () => makePiManagedRuntime(layer, { agentDirectory: () => directory, packageName: "pi-test" }),
      startup: () => Effect.void,
    });
    yield* Effect.promise(() => slot.start(undefined));
    yield* Effect.promise(() => Promise.all([slot.shutdown(), slot.shutdown()]));
    const contents = yield* Effect.promise(() => fs.readFile(nodePath.join(directory, "logs", "pi-test.jsonl"), "utf8"));
    expect(contents).toContain("rejection");
    expect(contents).not.toContain(secret);
    expect(contents.trim().split("\n")).toHaveLength(1);
  }),
);

it.live("drains the first burst in order when a managed runtime closes immediately", () =>
  Effect.gen(function* () {
    const directory = yield* logDirectory;
    const messages = ["first\nline", "second", "last"];
    yield* Effect.acquireUseRelease(
      Effect.sync(() => makePiManagedRuntime(Layer.empty, { agentDirectory: () => directory, packageName: "pi-test" })),
      (runtime) => Effect.promise(() => runtime.run(Effect.forEach(messages, (message) => Effect.logWarning(message)))),
      (runtime) => Effect.promise(() => runtime.dispose()),
    );
    const contents = yield* Effect.promise(() => fs.readFile(nodePath.join(directory, "logs", "pi-test.jsonl"), "utf8"));
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ message: Schema.String })));
    const records = yield* Effect.forEach(Str.split(Str.trim(contents), "\n"), (line) => decode(line));
    expect(Arr.map(records, (record) => record.message)).toEqual(messages);
  }),
);

it.live("drops excess synchronous logs with a diagnostic and keeps complete JSON lines", () =>
  Effect.gen(function* () {
    const directory = yield* logDirectory;
    const layer = piHostFileLoggerLayer({ agentDirectory: () => directory, packageName: "pi-test" });
    yield* Effect.gen(function* () {
      yield* Effect.logWarning("x".repeat(100_000));
      for (let i = 0; i < 1_000; i++) yield* Effect.logWarning(`record-${i}`);
    }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true), Effect.provide(layer));
    const contents = yield* Effect.promise(() => fs.readFile(nodePath.join(directory, "logs", "pi-test.jsonl"), "utf8"));
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ message: Schema.String })));
    const records = yield* Effect.forEach(contents.trim().split("\n"), (line) => decode(line));
    expect(contents).not.toContain("x".repeat(100));
    expect(records.length).toBeLessThan(1_000);
    expect(records.some(({ message }) => message.includes("dropped"))).toBe(true);
  }),
);

it.live("writes to the package JSONL file before shutdown and stays off the TTY", () =>
  Effect.gen(function* () {
    const directory = yield* logDirectory;
    const consoleCalls = yield* silencedConsole;
    const layer = piHostFileLoggerLayer({ agentDirectory: () => directory, packageName: "pi-test" });
    const context = yield* Layer.build(layer);
    yield* Effect.logWarning("usage refresh failed").pipe(Effect.provide(context));

    const contents = yield* Effect.tryPromise(() => fs.readFile(nodePath.join(directory, "logs", "pi-test.jsonl"), "utf8")).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.repeat({ while: Str.isEmpty, schedule: Schedule.spaced("10 millis"), times: 200 }),
    );
    expect(contents).toContain("usage refresh failed");
    expect(consoleCalls()).toBe(0);
  }),
);

it.live("rotates one generation once the host log passes its size bound", () =>
  Effect.gen(function* () {
    const { directory, logPath } = yield* existingLog(Fn.pipe("x", Str.repeat(1_000_001)));
    yield* logThrough(() => directory, "after rotation");

    const rotated = yield* Effect.promise(() => fs.readFile(`${logPath}.1`, "utf8"));
    const current = yield* Effect.promise(() => fs.readFile(logPath, "utf8"));
    expect(rotated).toHaveLength(1_000_001);
    expect(current).toContain("after rotation");
    expect(current).not.toContain("xxx");
  }),
);

it.live("absorbs an uncreatable log directory and writes nothing", () =>
  Effect.gen(function* () {
    const directory = yield* logDirectory;
    const consoleCalls = yield* silencedConsole;
    const blocked = nodePath.join(directory, "logs");
    yield* Effect.promise(() => fs.writeFile(blocked, ""));

    yield* logThrough(() => directory, "must not escape as a failure");

    expect(yield* Effect.promise(() => fs.readFile(blocked, "utf8"))).toBe("");
    expect(consoleCalls()).toBe(0);
  }),
);
