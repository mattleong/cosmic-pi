import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, fstatSync, readFileSync, readdirSync } from "node:fs";
import { setImmediate, setTimeout } from "node:timers/promises";
import * as Schema from "effect/Schema";
import { createJiti } from "jiti";
import { recordingExtensionHost } from "../packages/pi-cosmic-core/src/testing/extension-host.ts";
import {
  extensionApiFixture,
  extensionContextFixture,
} from "../packages/pi-cosmic-core/src/testing/host.ts";

if (!process.env.COSMIC_BENCH) throw new Error("Run node scripts/bench-runtime.ts --soak");
const jiti = createJiti(import.meta.url, { fsCache: false });
type Register = (pi: ReturnType<typeof extensionApiFixture>) => void;
const askUser = await jiti.import<Register>("../packages/pi-ask-user/index.ts", { default: true });
const backgroundTask = await jiti.import<Register>("../packages/pi-background-task/index.ts", {
  default: true,
});
const ctx = extensionContextFixture({ hasUI: true, cwd: process.cwd() });

function fixture() {
  const bus = extensionApiFixture().events;
  const listeners = new Set<() => void>();
  const host = recordingExtensionHost(
    {},
    {
      getSettings: () => ({ shellPath: "/bin/bash" }),
      events: {
        emit: (channel, data) => bus.emit(channel, data),
        on(channel, handler) {
          const unsubscribe = bus.on(channel, handler);
          listeners.add(unsubscribe);
          return () => {
            listeners.delete(unsubscribe);
            unsubscribe();
          };
        },
      },
    },
  );
  askUser(host.pi);
  backgroundTask(host.pi);
  const baseline = new Set(listeners);
  return {
    ...host,
    subscriptions: () => [...listeners].filter((listener) => !baseline.has(listener)).length,
  };
}

type Host = ReturnType<typeof fixture>;
const started = Schema.decodeUnknownSync(
  Schema.Struct({
    action: Schema.Literal("start"),
    snapshot: Schema.Struct({ id: Schema.String }),
  }),
);
const listed = Schema.decodeUnknownSync(
  Schema.Struct({ tasks: Schema.Array(Schema.Struct({ id: Schema.String })) }),
);

async function startTask(host: Host) {
  const tool = host.tools.get("background_task");
  assert(tool);
  const marker = `${randomUUID()}.pid`;
  // A shell builtin waits on the task's stdin pipe. Even a killed worker closes
  // the pipe, and the independent timeout bounds the lifetime if cleanup fails.
  const result = await tool.execute(
    "start",
    { action: "start", command: `echo $$ > ${marker}; read -t 30 value` },
    undefined,
    undefined,
    ctx,
  );
  const {
    snapshot: { id },
  } = started(result.details);
  for (let i = 0; i < 500; i++) {
    if (existsSync(marker)) {
      const pid = Number(readFileSync(marker, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 1) {
        process.kill(-pid, 0);
        return { id, pid };
      }
    }
    // oxlint-disable-next-line no-await-in-loop -- wait for the spawned shell to publish its PID
    await setTimeout(10);
  }
  throw new Error("Task didn't publish its PID");
}

function assertGone(pid: number) {
  assert.throws(
    () => process.kill(-pid, 0),
    { code: "ESRCH" },
    `Task group ${pid} survived cleanup`,
  );
}

const replacements = 25;
async function cycle() {
  let host = fixture();
  let finalTask;
  try {
    await host.emit("session_start", ctx);
    const active = host.subscriptions();
    assert(active > 0 && host.tools.has("ask_user"));
    const task = await startTask(host);
    await host.emit("session_shutdown", ctx, { type: "session_shutdown", reason: "reload" });
    assert.equal(host.subscriptions(), 0);
    host = fixture();
    await host.emit("session_start", ctx, { type: "session_start", reason: "reload" });
    assert.equal(host.subscriptions(), active);
    const tool = host.tools.get("background_task");
    assert(tool);
    const result = await tool.execute("list", { action: "list" }, undefined, undefined, ctx);
    assert.deepEqual(
      listed(result.details).tasks.map(({ id }) => id),
      [task.id],
    );
    process.kill(-task.pid, 0);
    for (let i = 0; i < replacements; i++) {
      const oldTasks = host.tools.get("background_task");
      const oldQuestions = host.tools.get("ask_user");
      assert(oldTasks && oldQuestions);
      // oxlint-disable-next-line no-await-in-loop -- check each settled generation before replacing it
      await host.emit("session_tree", ctx);
      if (i === 0) assertGone(task.pid);
      assert.notEqual(host.tools.get("background_task"), oldTasks);
      assert.notEqual(host.tools.get("ask_user"), oldQuestions);
      assert.equal(host.subscriptions(), active);
    }
    finalTask = await startTask(host);
  } finally {
    await host.emit("session_shutdown", ctx);
  }
  assertGone(finalTask.pid);
  assert.equal(host.subscriptions(), 0);
}

const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(2);
const closed = Schema.is(Schema.Struct({ code: Schema.Literal("EBADF") }));

function descriptorCount() {
  const directory = process.platform === "darwin" ? "/dev/fd" : "/proc/self/fd";
  return readdirSync(directory).filter((entry) => {
    // The descriptor used to enumerate the directory is already closed.
    try {
      fstatSync(Number(entry));
      return true;
    } catch (error) {
      if (closed(error)) return false;
      throw error;
    }
  }).length;
}

async function sample(count: number) {
  await setImmediate();
  assert(globalThis.gc);
  globalThis.gc();
  const { heapUsed, rss } = process.memoryUsage();
  const resources = process.getActiveResourcesInfo().toSorted();
  console.log(
    `${count} replacements: heap ${mib(heapUsed)} MiB, RSS ${mib(rss)} MiB, ${descriptorCount()} open FDs, Node resources: ${resources.join(", ") || "none"}`,
  );
}

console.log(
  "pi-ask-user + pi-background-task on recording hosts (synthetic reload events, not Pi /reload)",
);
await cycle();
await sample(0);
for (let i = 1; i <= 20; i++) {
  // oxlint-disable-next-line no-await-in-loop -- do not overlap task-owner leases
  await cycle();
  // oxlint-disable-next-line no-await-in-loop -- collect only after shutdown
  if (i % 4 === 0) await sample(i * replacements);
}
console.log(
  "20 reload handoffs; 40 task groups retired; session subscriptions balanced after every shutdown (excluding warmup)",
);
