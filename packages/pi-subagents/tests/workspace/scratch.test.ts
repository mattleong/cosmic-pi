import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Bounded from "pi-cosmic-core/platform/process";
import { vi } from "vitest";
import { withScratchIndex } from "../../src/boundary/git-capture.ts";
import { gitPath } from "../../src/boundary/git-repository.ts";
import * as Process from "../../src/boundary/git-worktree-process.ts";
import { WorkspaceError } from "../../src/workspace/model.ts";
import { nodeFsPromises as fs, nodePath as path } from "../support/node-builtins.ts";
import {
  exists,
  failureOf,
  interruptAtRecordSave,
  io,
  openWorkspaceService,
  readText,
  registryOf,
  temporaryDirectory,
  workspaceTarget,
  workspaceTests,
  writeFile,
} from "./fixtures/repository.ts";

const unconfirmed = WorkspaceError.make({ operation: "git", cleanupUnconfirmed: true, message: "private diagnostic sentinel" });

it.effect("removes a cancelled scratch index and its lock without touching unrelated files", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory("workspace-scratch-");
    yield* writeFile(path.join(root, "index"), "unrelated");
    const ready = yield* Deferred.make<void>();
    const pending = yield* withScratchIndex(root, ({ GIT_INDEX_FILE: index }) =>
      Effect.gen(function* () {
        yield* writeFile(index, "scratch");
        yield* writeFile(`${index}.lock`, "lock");
        yield* Deferred.succeed(ready, undefined);
        return yield* Effect.never;
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(ready);
    yield* Fiber.interrupt(pending);
    expect(yield* io(() => fs.readdir(root))).toEqual(["index"]);
    expect(yield* readText(root, "index")).toBe("unrelated");
  }),
);

it.effect("retains scratch evidence when Git cleanup cannot be confirmed", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory("workspace-retained-");
    const index = yield* Deferred.make<string>();
    const error = yield* failureOf(
      withScratchIndex(root, ({ GIT_INDEX_FILE: file }) =>
        Effect.gen(function* () {
          yield* writeFile(file, "evidence");
          yield* Deferred.succeed(index, file);
          return yield* unconfirmed;
        }),
      ),
    );
    expect(error.cleanupUnconfirmed).toBe(true);
    expect(yield* readText(yield* Deferred.await(index))).toBe("evidence");
  }),
);

it.effect("collection does not delete unrelated files sharing its retirement prefix", () =>
  Effect.gen(function* () {
    const agent = yield* temporaryDirectory("workspace-collection-");
    const registry = registryOf(agent);
    yield* io(() => fs.mkdir(registry, { mode: 0o700 }));
    yield* writeFile(path.join(registry, ".collected-notes"), "unrelated");
    const successor = yield* openWorkspaceService(agent);
    yield* successor.service.listRecords.pipe(Effect.ensuring(successor.close));
    expect(yield* readText(registry, ".collected-notes")).toBe("unrelated");
  }),
);

const test = workspaceTests([["main.ts", "initial\n"]]);

for (const confirmed of [false, true]) {
  test(`interrupted capture ${confirmed ? "removes" : "retains"} its scratch and enclosing workspace when Git cleanup is ${confirmed ? "confirmed" : "uncertain"}`, function* (service, root) {
    const started = yield* Deferred.make<string>();
    let running = true;
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(123),
      exitCode: Effect.never,
      isRunning: Effect.sync(() => running),
      kill: () =>
        Effect.sync(() => {
          running = !confirmed;
        }),
      stdin: Sink.drain,
      stdout: Stream.never,
      stderr: Stream.never,
      all: Stream.never,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
    const run = Bounded.runBoundedProcessNode;
    const spy = vi.spyOn(Bounded, "runBoundedProcessNode").mockImplementation((request) => {
      const index = request.environment?.GIT_INDEX_FILE;
      if (!index) return run(request);
      const spawner = ChildProcessSpawner.make(() => Deferred.succeed(started, index).pipe(Effect.as(handle)));
      // Exercise the real runner's cancellation observer without signalling an actual process group.
      return Bounded.runBoundedProcessScoped({ ...request, detached: false, sweepProcessTreeOnExit: false }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    });
    const index = yield* Effect.gen(function* () {
      const pending = yield* Effect.forkChild(service.create({ sourceCwd: root, ownerId: "parent" }));
      const file = yield* Deferred.await(started);
      yield* Fiber.interrupt(pending);
      expect(Exit.hasInterrupts(yield* Fiber.await(pending))).toBe(true);
      return file;
    }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
    expect(yield* exists(index)).toBe(!confirmed);
    expect((yield* service.listRecords).records.map((record) => record.status)).toEqual(confirmed ? [] : ["creating"]);
  });
}

test("cancelling the first creating record leaves no abandoned workspace", function* (service, root) {
  const exit = yield* interruptAtRecordSave(service.create({ sourceCwd: root, ownerId: "parent" }), () => true);
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(yield* service.listRecords).toEqual({ records: [], unavailable: [] });
});

test("cancelling the pre-rebuild backup drops the copy and leaves the worker and its staging intact", function* (service, root) {
  const handle = yield* service.create({ sourceCwd: root, ownerId: "parent" });
  const target = workspaceTarget(handle);
  yield* writeFile(path.join(handle.cwd, "main.ts"), "staged\n");
  yield* Process.git(handle.cwd, ["add", "main.ts"]);
  yield* writeFile(path.join(handle.cwd, "main.ts"), "unstaged\n");
  yield* writeFile(path.join(root, "new.ts"), "parent\n");
  const before = yield* io(() => fs.readdir(handle.artifactRoot));
  const parentIndex = yield* gitPath(root, "index");
  const workerIndex = yield* gitPath(handle.cwd, "index");
  const copy = fs.copyFile;
  let capturedParent = false;
  const spy = vi.spyOn(fs, "copyFile").mockImplementation((from, to, mode) =>
    copy(from, to, mode).then(() => {
      if (String(from) === parentIndex) capturedParent = true;
      if (capturedParent && String(from) === workerIndex) fiber.interruptUnsafe();
      return undefined;
    }),
  );
  const fiber = yield* Effect.forkChild(service.rebase(target));
  const exit = yield* Fiber.await(fiber).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(yield* io(() => fs.readdir(handle.artifactRoot))).toEqual(before);
  expect(yield* readText(handle.cwd, "main.ts")).toBe("unstaged\n");
  expect(yield* Process.git(handle.cwd, ["show", ":main.ts"])).toBe("staged\n");
});

test("collection retains a finished record on uncertain Git cleanup without logging private diagnostics", function* (service, root, agent) {
  const handle = yield* service.create({ sourceCwd: root, ownerId: "parent" });
  yield* service.discard(workspaceTarget(handle));
  yield* io(() => fs.utimes(path.join(handle.artifactRoot, "record.json"), 0, 0));
  const entries: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const logger = Logger.make((options) => void entries.push(Logger.formatStructured.log(options)));
  const spy = vi.spyOn(Process, "repositoryGit").mockReturnValue(Effect.fail(unconfirmed));
  const listing = yield* Effect.gen(function* () {
    const successor = yield* openWorkspaceService(agent);
    return yield* successor.service.listRecords.pipe(Effect.ensuring(successor.close));
  }).pipe(Effect.provide(Logger.layer([logger])), Effect.ensuring(Effect.sync(() => spy.mockRestore())));
  expect(listing.records[0]?.handle.workspaceId).toBe(handle.workspaceId);
  expect(entries.some((entry) => entry.annotations.cleanupUnconfirmed === true)).toBe(true);
  expect(JSON.stringify(entries)).not.toContain(unconfirmed.message);
});
