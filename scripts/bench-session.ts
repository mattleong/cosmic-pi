import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { createJiti } from "jiti";
import { recordingExtensionHost } from "../packages/pi-cosmic-core/src/testing/extension-host.ts";
import {
  extensionApiFixture,
  extensionContextFixture,
} from "../packages/pi-cosmic-core/src/testing/host.ts";

if (!process.env.COSMIC_BENCH) throw new Error("Run node scripts/bench-runtime.ts");
const jiti = createJiti(import.meta.url, { fsCache: false });
type Register = (
  pi: ReturnType<typeof extensionApiFixture>,
  loadSettings: () => Promise<void>,
) => void;
const register = await jiti.import<Register>("../packages/pi-ask-user/index.ts", { default: true });
const ctx = extensionContextFixture({ hasUI: true, cwd: process.cwd() });

function fixture() {
  let listeners = 0;
  let registrations = 0;
  const bus = extensionApiFixture().events;
  const host = recordingExtensionHost(
    {},
    {
      // The recording host normally retains every tool definition, including retired ones.
      registerTool: () => {
        registrations++;
      },
      events: {
        emit: (channel, data) => bus.emit(channel, data),
        on(channel, handler) {
          const unsubscribe = bus.on(channel, handler);
          listeners++;
          return () => {
            unsubscribe();
            listeners--;
          };
        },
      },
    },
  );
  let baseline = 0;
  return {
    start: () => {
      register(host.pi, () => Promise.resolve());
      baseline = listeners;
      return host.emit("session_start", ctx);
    },
    replace: () => host.emit("session_tree", ctx),
    shutdown: () => host.emit("session_shutdown", ctx),
    subscriptions: () => listeners - baseline,
    registrations: () => registrations,
  };
}

async function timed(operation: () => Promise<void>) {
  const start = performance.now();
  await operation();
  return performance.now() - start;
}

async function cycle(replacements: number) {
  const host = fixture();
  const replace = [];
  let start, active, shutdown;
  try {
    start = await timed(host.start);
    active = host.subscriptions();
    assert(active > 0 && host.registrations() > 0, "session did not activate");
    for (let i = 0; i < replacements; i++) {
      const before = host.registrations();
      // oxlint-disable-next-line no-await-in-loop -- measure settled replacements, not races
      replace.push(await timed(host.replace));
      assert(host.registrations() > before, "replacement did not activate");
      assert.equal(host.subscriptions(), active);
    }
  } finally {
    shutdown = await timed(host.shutdown);
  }
  assert.equal(host.subscriptions(), 0);
  return { start, replace, active, shutdown };
}

async function snapshot() {
  await setImmediate();
  assert(globalThis.gc);
  globalThis.gc();
  const { heapUsed, rss } = process.memoryUsage();
  return { heapUsed, rss, resources: process.getActiveResourcesInfo().toSorted() };
}

function report(label: string, samples: number[]) {
  const sorted = samples.toSorted((left, right) => left - right);
  const percentile = (p: number) => {
    const sample = sorted[Math.ceil(p * sorted.length) - 1];
    assert(sample !== undefined);
    return sample.toFixed(3);
  };
  console.log(
    `${label} (n=${samples.length}): p50 ${percentile(0.5)} ms, p95 ${percentile(0.95)} ms`,
  );
}

console.log("Warm pi-ask-user (fake host, real session runtime)");
const warmup = await cycle(50);
const before = await snapshot();
const results = [];
for (let i = 0; i < 20; i++) {
  // oxlint-disable-next-line no-await-in-loop -- reload only after the previous host shuts down
  const result = await cycle(25);
  assert.equal(result.active, warmup.active);
  results.push(result);
}
const after = await snapshot();
report(
  "Registration + session_start",
  results.map((sample) => sample.start),
);
report(
  "session_tree replacement",
  results.flatMap((sample) => sample.replace),
);
report(
  "session_shutdown",
  results.map((sample) => sample.shutdown),
);
const delta = (key: "heapUsed" | "rss") => ((after[key] - before[key]) / 1024 ** 2).toFixed(2);
console.log(`Post-GC change: heap ${delta("heapUsed")} MiB, RSS ${delta("rss")} MiB`);
console.log(
  `Session subscriptions: ${warmup.active} active, 0 after shutdown; Node resources:`,
  before.resources,
  "→",
  after.resources,
);

type SettingsProbe = {
  loadCodePreviewSettings: (
    cwd: string,
    trusted: boolean,
  ) => Promise<{
    toolCallTiming: boolean;
    readCollapsedLines: number;
    writeCollapsedLines: number;
  }>;
};
const { loadCodePreviewSettings } = await jiti.import<SettingsProbe>(
  "../packages/pi-tool-presentation/src/config/store.ts",
);
async function loadSettings() {
  const settings = await loadCodePreviewSettings(process.cwd(), true);
  assert.equal(settings.toolCallTiming, false);
  assert.equal(settings.readCollapsedLines, 8);
  assert.equal(settings.writeCollapsedLines, 7);
}
await loadSettings();
const loads = [];
for (let i = 0; i < 100; i++) {
  // oxlint-disable-next-line no-await-in-loop -- measure settled loads, not time waiting for other loads
  loads.push(await timed(loadSettings));
}
report("One-shot settings load (three warm files)", loads);
