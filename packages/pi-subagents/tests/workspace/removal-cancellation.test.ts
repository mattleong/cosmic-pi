import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import { expect } from "vitest";
import { nodePath as path } from "../support/node-builtins.ts";
import { processAlive } from "../support/process-liveness.ts";
import { exists, failureOf, prepareIntegration, readText, workspaceTarget, workspaceTests, writeFile } from "./fixtures/repository.ts";

// Keep signals outside the prepared checkout so a stale integration can't fail just because a hook changed its files.
const blockingHook = (name: string) => ({
  command: ["/bin/sh", "-c", 'echo $$ > "../$1.tmp" && mv "../$1.tmp" "../$1" && exec sleep 30', "sh", name],
  timeout: 5,
});
const test = workspaceTests([["main", "baseline"]], [], { worktreeRemove: [blockingHook("remove.pid")] });

for (const phase of ["failed setup", "interrupted setup", "committed rebase"]) {
  test(`cancellation leaves obsolete preparation cleanup for later after ${phase}`, function* (service, root) {
    const handle = yield* service.create({ sourceCwd: root, ownerId: "parent" });
    const target = workspaceTarget(handle);
    yield* writeFile(path.join(handle.cwd, "main"), "worker");
    const { prepared, integration } = yield* prepareIntegration(service, handle);
    const rebase = phase === "committed rebase";
    const interruptSetup = phase === "interrupted setup";
    if (rebase) yield* writeFile(path.join(root, "parent"), "fresh");
    const hooks = [interruptSetup ? blockingHook("setup.pid") : { command: ["/bin/sh", "-c", "exit 1"] }];
    const run = rebase ? service.rebase(target).pipe(Effect.asVoid) : service.runCreateHooks({ ...integration, hooks });
    const running = yield* Effect.forkChild(run);
    const pid = Number(
      yield* readText(handle.artifactRoot, interruptSetup ? "setup.pid" : "remove.pid").pipe(
        Effect.retry(Schedule.spaced("20 millis")),
        Effect.timeout("10 seconds"),
      ),
    );
    yield* Fiber.interrupt(running);
    expect(Exit.hasInterrupts(yield* Fiber.await(running))).toBe(true);
    expect(processAlive(pid)).toBe(false);
    const record = yield* service.inspect(target);
    expect(record.status).toBe(rebase ? "active" : "frozen");
    expect(record.preparation).toBeUndefined();
    if (rebase) {
      expect(record.rebasedTree).toBeDefined();
      expect(yield* readText(handle.cwd, "parent")).toBe("fresh");
      expect(yield* readText(handle.cwd, "main")).toBe("worker");
    }
    yield* failureOf(service.integrate(integration));
    expect(yield* readText(root, "main")).toBe("baseline");
    expect(yield* exists(prepared.cwd)).toBe(true);
    if (interruptSetup) expect(yield* exists(path.join(handle.artifactRoot, "remove.pid"))).toBe(false);
  });
}
