import { SessionManager } from "@earendil-works/pi-coding-agent";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { BackgroundTaskService } from "../src/task/service.ts";
import { describe, expect, it, vi } from "vitest";
import { parkTaskOwner, takeTaskOwner, taskOwner } from "../src/boundary/task-owner.ts";

const sessionKey = () => {
  const cwd = process.cwd();
  const manager = SessionManager.inMemory(cwd);
  return { manager, sessionId: manager.getSessionId(), cwd, projectTrusted: true };
};

const parkedOwner = (key: ReturnType<typeof sessionKey>) => {
  const owner = taskOwner();
  const close = vi.spyOn(owner, "dispose");
  const timer = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timer.signal);
  try {
    parkTaskOwner(key, owner);
  } finally {
    timeout.mockRestore();
  }
  return { owner, close, expire: () => timer.abort() };
};

describe("task owner reload lease", () => {
  it("hands off once to the same live session, not another manager with the same ID", () => {
    const key = sessionKey();
    const { owner, close, expire } = parkedOwner(key);
    const otherManager = SessionManager.inMemory(key.cwd);
    expect(takeTaskOwner({ ...key, manager: otherManager }, true).owner).toBeUndefined();
    expect(takeTaskOwner(key, true).owner).toBe(owner);
    expect(takeTaskOwner(key, true).owner).toBeUndefined();
    expire();
    expect(close).not.toHaveBeenCalled();
    return owner.dispose();
  });

  effectIt.live("keeps undelivered notices if the host detaches during reattachment", () =>
    Effect.gen(function* () {
      const owner = yield* Effect.acquireRelease(Effect.sync(taskOwner), (current) => Effect.tryPromise(current.dispose).pipe(Effect.orDie));
      const ids = yield* Effect.tryPromise((signal) =>
        owner.run(
          BackgroundTaskService.use((service) =>
            Effect.gen(function* () {
              const start = service.start({ command: "cat >/dev/null", cwd: process.cwd(), notify: "exit" });
              const first = yield* start;
              const second = yield* start;
              yield* service.stopAll(true);
              return [first.id, second.id];
            }),
          ),
          signal,
        ),
      );
      const received: string[] = [];
      owner.attach({
        publish: owner.detach,
        notify: () => {
          throw new Error("Retired host received a notice");
        },
      });
      owner.attach({
        publish: () => {},
        notify: ({ task }) => {
          received.push(task.id);
          owner.detach();
        },
      });
      expect(received).toHaveLength(1);
      owner.attach({ publish: () => {}, notify: ({ task }) => received.push(task.id) });
      expect(received.toSorted()).toEqual(ids.toSorted());
    }),
  );

  it("closes an unclaimed owner when the lease expires", () => {
    const key = sessionKey();
    const { close, expire } = parkedOwner(key);
    expire();
    expect(close).toHaveBeenCalledOnce();
    expect(takeTaskOwner(key, true).owner).toBeUndefined();
  });

  it.each([false, true])("closes an owner instead of adopting it (reload: %s)", (reload) => {
    const key = sessionKey();
    const { close, expire } = parkedOwner(key);
    const candidate = reload ? { ...key, projectTrusted: false } : key;
    const result = takeTaskOwner(candidate, reload);
    expect(result.owner).toBeUndefined();
    if (!result.cleanup) throw new Error("A mismatched lease wasn't closed");
    return result.cleanup.then(() => {
      expire();
      expect(close).toHaveBeenCalledOnce();
      return undefined;
    });
  });
});
