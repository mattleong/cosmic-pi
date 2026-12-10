import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { nodeFilePlatformLayer } from "pi-cosmic-core";
import { childWarningsCheck } from "../src/application/doctor.ts";
import {
  appendChildWarnings,
  childWarningEntry,
  childWarningLogPath,
  ChildWarningLog,
  MAX_CHILD_WARNING_TEXT_CHARS,
  MAX_CHILD_WARNINGS,
  readChildWarnings,
  type ChildWarningReport,
} from "../src/boundary/child-warning-log.ts";
import { nodeFsPromises as fs, nodePath as path } from "./support/node-builtins.ts";
import { temporaryDirectory } from "./workspace/fixtures/repository.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const temporaryAgent = temporaryDirectory("child-warning-log-");
const AT = Date.UTC(2026, 11, 9, 10, 15);

const report = (overrides: Partial<ChildWarningReport> = {}): ChildWarningReport => ({
  at: AT,
  runId: "agent-1",
  profile: "worker",
  model: "openai-codex/gpt-5.6-sol",
  effort: "medium",
  routeSource: "global",
  candidateIndex: 0,
  writeIntent: "writer",
  writerWorkspaceMode: "shared-checkout",
  depth: 2,
  cwd: "/work/project",
  warning: "The test database isn't reachable.",
  ...overrides,
});

const storedEntries = (agent: string) =>
  readChildWarnings(agent).pipe(
    Effect.map((record) => (record.kind === "readable" ? record.entries : [])),
    Effect.provide(nodeFilePlatformLayer),
  );

/** Waits for the background writer to save `count` warnings. */
const awaitStored = (agent: string, count: number) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt++) {
      const entries = yield* storedEntries(agent);
      if (entries.length >= count) return entries;
      yield* Effect.sleep("10 millis");
    }
    return yield* Effect.die(new Error("The warning was never saved."));
  });

/** Records the reports, then runs `then` while the log, and so its writer, is still open. */
const recordWith = <A, E, R>(
  agent: string,
  reports: ReadonlyArray<ChildWarningReport>,
  then: Effect.Effect<A, E, R>,
) =>
  ChildWarningLog.use((log) =>
    Effect.forEach(reports, log.record, { discard: true }).pipe(Effect.andThen(then)),
  ).pipe(
    Effect.provide(
      ChildWarningLog.layer({ agentDirectory: agent, sessionKey: "session-1" }).pipe(
        Layer.provide(nodeFilePlatformLayer),
      ),
    ),
  );

describe("child warning record", () => {
  it.live("saves a warning with its run's facts in a private file", () =>
    Effect.gen(function* () {
      const agent = yield* temporaryAgent;
      expect(yield* recordWith(agent, [report()], awaitStored(agent, 1))).toEqual([
        {
          at: "2026-12-09T10:15:00.000Z",
          session: "session-1",
          runId: "agent-1",
          profile: "worker",
          model: "openai-codex/gpt-5.6-sol",
          effort: "medium",
          routeSource: "global",
          candidateIndex: 0,
          writeIntent: "writer",
          writerWorkspaceMode: "shared-checkout",
          depth: 2,
          cwd: "/work/project",
          warning: "The test database isn't reachable.",
        },
      ]);
      const stat = yield* Effect.promise(() => fs.stat(childWarningLogPath(agent)));
      expect(stat.mode & 0o077).toBe(0);
    }),
  );

  it.live("keeps the newest warnings, dropping the oldest and any that no longer decode", () =>
    Effect.gen(function* () {
      const agent = yield* temporaryAgent;
      const file = childWarningLogPath(agent);
      yield* Effect.promise(() => fs.mkdir(path.dirname(file), { recursive: true }));
      const seeded = Arr.map(Arr.range(1, MAX_CHILD_WARNINGS), (index) =>
        childWarningEntry(report({ warning: `warning ${index}` }), undefined),
      );
      yield* Effect.promise(() =>
        fs.writeFile(file, encodeJson({ warnings: [{ malformed: true }, ...seeded] })),
      );
      yield* recordWith(
        agent,
        [report({ warning: "newest" })],
        Effect.gen(function* () {
          for (;;) {
            const entries = yield* storedEntries(agent);
            if (entries.at(-1)?.warning === "newest") return;
            yield* Effect.sleep("10 millis");
          }
        }).pipe(Effect.timeout("5 seconds")),
      );
      const entries = yield* storedEntries(agent);
      expect(entries).toHaveLength(MAX_CHILD_WARNINGS);
      expect(entries[0]?.warning).toBe("warning 2");
      expect(entries.at(-1)?.warning).toBe("newest");
    }),
  );

  it.live("never stores credentials, terminal controls, or unbounded text", () =>
    Effect.gen(function* () {
      const agent = yield* temporaryAgent;
      const [entry] = yield* recordWith(
        agent,
        [
          report({
            warning: `\u001b]0;retitled\u0007Login failed: api_key=hunter2-secret Authorization: Bearer abc.def.ghi\n\u001b[31mred\u001b[0m ${Fn.pipe("x", Str.repeat(10_000))}`,
            cwd: "/work/\u001b[2Jproject",
          }),
        ],
        awaitStored(agent, 1),
      );
      const source = yield* Effect.promise(() => fs.readFile(childWarningLogPath(agent), "utf8"));
      for (const secret of ["hunter2-secret", "abc.def.ghi", "retitled"])
        expect(source).not.toContain(secret);
      expect(source).not.toMatch(/\\u001b|\\u0007|\\n/u);
      expect(entry?.warning).toContain("[REDACTED]");
      expect(entry?.warning.length).toBeLessThanOrEqual(MAX_CHILD_WARNING_TEXT_CHARS);
      expect(entry?.cwd).toBe("/work/project");
    }),
  );

  it.live("logs a failed save without failing the caller", () =>
    Effect.gen(function* () {
      const warnings: Array<unknown> = [];
      const logger = Logger.make((options) => {
        if (options.logLevel === "Warn") warnings.push(options.message);
      });
      const agent = yield* temporaryAgent;
      // A file where the state directory belongs makes every save fail.
      yield* Effect.promise(() => fs.writeFile(path.join(agent, "subagents"), ""));
      yield* recordWith(
        agent,
        [report()],
        Effect.gen(function* () {
          for (;;) {
            if (warnings.length > 0) return;
            yield* Effect.sleep("10 millis");
          }
        }),
      ).pipe(
        Effect.timeout("5 seconds"),
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );
      expect(warnings.length).toBeGreaterThan(0);
    }),
  );

  it.live("appends under the document lock without losing concurrent warnings", () =>
    Effect.gen(function* () {
      const agent = yield* temporaryAgent;
      const file = childWarningLogPath(agent);
      yield* Effect.forEach(
        Arr.range(1, 8),
        (index) =>
          appendChildWarnings(file, [
            childWarningEntry(report({ warning: `warning ${index}` }), undefined),
          ]),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.provide(nodeFilePlatformLayer));
      expect(yield* storedEntries(agent)).toHaveLength(8);
    }),
  );
});

describe("doctor's warning summary", () => {
  const day = 24 * 60 * 60 * 1000;
  const entry = (at: number) => childWarningEntry(report({ at }), undefined);

  it("warns while a warning arrived in the last week", () => {
    const check = childWarningsCheck(
      { kind: "readable", entries: [entry(AT - 10 * day), entry(AT - day)] },
      "~/.pi/agent/subagents/child-warnings.json",
      AT,
    );
    expect(check.status).toBe("warning");
    expect(check.detail).toContain("The test database isn't reachable.");
  });

  it("is ok with no recent warnings, and warns when the record can't be read", () => {
    const file = "~/.pi/agent/subagents/child-warnings.json";
    expect(childWarningsCheck({ kind: "readable", entries: [] }, file, AT).status).toBe("ok");
    expect(
      childWarningsCheck({ kind: "readable", entries: [entry(AT - 10 * day)] }, file, AT).status,
    ).toBe("ok");
    expect(childWarningsCheck({ kind: "unreadable" }, file, AT).status).toBe("warning");
  });
});
