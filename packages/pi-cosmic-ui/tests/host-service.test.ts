import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";
import { AgentDirectory, decodeUnknownOrUndefined, type JsonObject } from "pi-cosmic-core";
import {
  deferredPromise,
  extensionContextFixture,
  type InMemoryDocuments,
  makeInMemoryDocuments,
  provideBuiltLayer,
  yieldUntil,
} from "pi-cosmic-core/testing";
import {
  abortablePendingExec,
  execOk,
  execResult,
  nativeUsage,
  usageEntry,
  type ExecResult,
} from "./support/host.ts";
import { createSessionUsageReader } from "../src/boundary/host-usage.ts";
import { CosmicUiConfigStore } from "../src/config/store.ts";
import { CosmicUiService, createProjection, resetProjection } from "../src/protocol/service.ts";
import { PiExec } from "../src/boundary/host-exec.ts";
import { RepositoryProbe } from "../src/probe/repository-probe.ts";

const SavedFooter = Schema.Struct({
  hidden: Schema.optional(Schema.Array(Schema.String)),
  density: Schema.optional(Schema.String),
});

const context = (cwd = "/project"): ExtensionContext =>
  extensionContextFixture({ cwd, mode: "tui", sessionManager: { getCwd: () => cwd } });

function serviceLayer(
  options: {
    exec?: ExtensionAPI["exec"];
    startPolling?: boolean;
    context?: MutableRef.MutableRef<ExtensionContext>;
    documents?: Readonly<Record<string, JsonObject>>;
    store?: Pick<InMemoryDocuments, "documents" | "layer">;
    projectTrusted?: boolean;
    canPublish?: () => boolean;
    onChange?: () => void;
    onUsageChange?: () => void;
  } = {},
) {
  const projection = createProjection();
  const contextRef = options.context ?? MutableRef.make(context());
  const store = options.store ?? makeInMemoryDocuments(options.documents);
  const platform = Layer.mergeAll(store.layer, Path.layer, AgentDirectory.layer("/agent"));
  const repository = CosmicUiConfigStore.layer.pipe(Layer.provide(platform));
  const probe = RepositoryProbe.layer.pipe(
    Layer.provide(PiExec.layerFrom(options.exec ?? (() => execOk()))),
  );
  const layer = CosmicUiService.layer({
    context: contextRef,
    readUsageTotals: createSessionUsageReader(MutableRef.get(contextRef).sessionManager),
    cwd: "/project",
    projection,
    onChange: options.onChange ?? (() => undefined),
    onUsageChange: options.onUsageChange,
    canPublish: options.canPublish,
    startPolling: options.startPolling ?? false,
    projectTrusted: options.projectTrusted ?? true,
  }).pipe(Layer.provide(Layer.merge(repository, probe)));
  return { layer, projection, contextRef, documents: store.documents };
}

type SessionEntries = ReturnType<ExtensionContext["sessionManager"]["getEntries"]>;

type Resolve = (value: ExecResult) => void;
const resolveWith = (resolve: Resolve | undefined, value: ExecResult) =>
  Effect.sync(() => resolve?.(value));

describe("Cosmic UI host service", () => {
  it.effect.each(["print", "json", "rpc"] as const)(
    "keeps preferences but starts no terminal polling or usage reads in %s",
    (mode) => {
      let reads = 0;
      let probes = 0;
      const ctx = extensionContextFixture({
        mode,
        sessionManager: {
          getEntries: () => {
            reads++;
            return [];
          },
        },
      });
      const { layer, projection } = serviceLayer({
        context: MutableRef.make(ctx),
        startPolling: true,
        exec: () => {
          probes++;
          return execOk();
        },
      });
      return Effect.gen(function* () {
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        let sleeps = 0;
        yield* Effect.gen(function* () {
          const service = yield* CosmicUiService;
          yield* service.refreshAll(true);
          yield* service.reconcileUsage();
          yield* clock.adjust("2 minutes");
          expect(reads).toBe(0);
          expect(probes).toBe(0);
          expect(sleeps).toBe(0);
          expect(MutableRef.get(projection).config).toBeDefined();
          yield* service.setFooterVisibility("openai.usage", false);
          expect(MutableRef.get(projection).config?.footer.hidden).toContain("openai.usage");
        }).pipe(
          provideBuiltLayer(layer),
          Effect.provideService(Clock.Clock, {
            currentTimeMillis: clock.currentTimeMillis,
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanos: clock.monotonicTimeNanos,
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: (duration) => {
              sleeps++;
              return clock.sleep(duration);
            },
          }),
        );
      });
    },
  );

  it.effect(
    "only probes visible footer segments and refreshes newly visible ones immediately",
    () => {
      const commands: string[] = [];
      const { layer, projection } = serviceLayer({
        startPolling: true,
        documents: {
          "/project/.pi/extensions/pi-cosmic-ui.json": { footer: { enabled: false } },
        },
        exec: (command) => {
          commands.push(command);
          return command === "gh"
            ? execOk('{"number":7,"url":"https://git.example.test/team/project/pull/7"}')
            : execOk("## main\n?? new.ts\n");
        },
      });
      return Effect.gen(function* () {
        const service = yield* CosmicUiService;
        yield* service.refreshAll(true);
        yield* TestClock.adjust("30 seconds");
        expect(commands).toEqual([]);

        yield* service.setFooterVisibility("pullRequest", false);
        yield* service.updateFooterConfig({ enabled: true });
        yield* yieldUntil(() => MutableRef.get(projection).gitStatus?.untracked === 1);
        yield* service.refreshAll(true);
        expect(commands).not.toContain("gh");

        yield* service.setFooterVisibility("git", false);
        expect(MutableRef.get(projection).gitStatus).toBeUndefined();
        commands.length = 0;
        yield* service.invalidateProbes();
        yield* service.refreshAll(true);
        yield* TestClock.adjust("30 seconds");
        expect(commands).toEqual([]);

        yield* service.setFooterVisibility("pullRequest", true);
        yield* yieldUntil(() => MutableRef.get(projection).pullRequestNumber === 7);
        yield* service.refreshGit(true);
        expect(commands).not.toContain("git");
        yield* service.updateFooterConfig({ enabled: false });
        expect(MutableRef.get(projection).pullRequestNumber).toBeUndefined();
        expect(MutableRef.get(projection).pullRequestUrl).toBeUndefined();
        yield* service.updateFooterConfig({ enabled: true });
        yield* yieldUntil(() => MutableRef.get(projection).pullRequestNumber === 7);
      }).pipe(provideBuiltLayer(layer));
    },
  );

  it.effect.each(["footer", "git", "pullRequest"] as const)(
    "hiding %s revokes only its pending probes, including any dirty diff",
    (hidden) => {
      const status = deferredPromise<ExecResult>();
      const pr = deferredPromise<ExecResult>();
      const commands: string[] = [];
      const { layer, projection } = serviceLayer({
        exec: (command) => {
          commands.push(command);
          return command === "gh" ? pr.promise : status.promise;
        },
      });
      return Effect.gen(function* () {
        const service = yield* CosmicUiService;
        const pending = yield* service.refreshAll(true).pipe(Effect.forkScoped);
        yield* yieldUntil(() => commands.length === 2);
        if (hidden === "footer") yield* service.updateFooterConfig({ enabled: false });
        else yield* service.setFooterVisibility(hidden, false);
        status.resolve(execResult("## main\n M old.ts\n"));
        pr.resolve(execResult('{"number":7,"url":"https://git.example.test/team/project/pull/7"}'));
        yield* Fiber.join(pending);
        if (hidden !== "pullRequest") expect(commands).toHaveLength(2);
        const result = MutableRef.get(projection);
        expect(result.gitStatus?.modified).toBe(hidden === "pullRequest" ? 1 : undefined);
        expect(result.pullRequestNumber).toBe(hidden === "git" ? 7 : undefined);
      }).pipe(Effect.scoped, provideBuiltLayer(layer));
    },
  );

  it.effect("coalesces concurrent Git refresh bursts", () => {
    let calls = 0;
    const { layer } = serviceLayer({
      exec: () => {
        calls++;
        return execOk("## main\n");
      },
    });
    return Effect.gen(function* () {
      const service = yield* CosmicUiService;
      yield* Effect.all(
        Array.from({ length: 20 }, () => service.refreshGit(true)),
        { concurrency: "unbounded", discard: true },
      );
      expect(calls).toBeGreaterThan(0);
      expect(calls).toBeLessThanOrEqual(2);
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect.each([
    ["/second", undefined],
    ["/project", 1],
  ] as const)(
    "keeps a completion only when a fresh callback context stays in the session (%s)",
    ([cwd, modified]) => {
      const pending = deferredPromise<ExecResult>();
      const contextRef = MutableRef.make(context("/project"));
      const { layer, projection } = serviceLayer({
        exec: () => pending.promise,
        context: contextRef,
      });
      return Effect.gen(function* () {
        const service = yield* CosmicUiService;
        const fiber = yield* service.refreshGit(true).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        MutableRef.set(contextRef, context(cwd));
        pending.resolve(execResult("## main\n M a.ts\n"));
        yield* Fiber.join(fiber);
        expect(MutableRef.get(projection).gitStatus?.modified).toBe(modified);
      }).pipe(Effect.scoped, provideBuiltLayer(layer));
    },
  );

  it.effect("invalidates old-branch Git and PR completions before forced follow-ups", () => {
    const oldResolvers = new Map<string, Resolve>();
    const nextResolvers = new Map<string, Resolve>();
    const calls = new Map<string, number>();
    const { layer, projection } = serviceLayer({
      exec: (command) => {
        const occurrence = (calls.get(command) ?? 0) + 1;
        calls.set(command, occurrence);
        const handle = deferredPromise<ExecResult>();
        (occurrence === 1 ? oldResolvers : nextResolvers).set(command, handle.resolve);
        return handle.promise;
      },
    });
    return Effect.gen(function* () {
      const service = yield* CosmicUiService;
      const old = yield* service.refreshAll(true).pipe(Effect.forkScoped);
      yield* yieldUntil(() => oldResolvers.size === 2);
      yield* service.invalidateProbes();
      const next = yield* service.refreshAll(true).pipe(Effect.forkScoped);
      yield* resolveWith(oldResolvers.get("git"), execResult("## old\n M old.ts\n"));
      yield* resolveWith(
        oldResolvers.get("gh"),
        execResult('{"number":1,"url":"https://git.example.test/team/project/pull/1"}'),
      );
      yield* yieldUntil(() => nextResolvers.size === 2);
      expect(MutableRef.get(projection).gitStatus).toBeUndefined();
      expect(MutableRef.get(projection).pullRequestNumber).toBeUndefined();
      expect(MutableRef.get(projection).pullRequestUrl).toBeUndefined();
      yield* resolveWith(nextResolvers.get("git"), execResult("## new\n"));
      yield* resolveWith(
        nextResolvers.get("gh"),
        execResult('{"number":2,"url":"https://git.example.test/team/project/pull/2"}'),
      );
      yield* Fiber.join(old);
      yield* Fiber.join(next);
      expect(MutableRef.get(projection).gitStatus).toMatchObject({ modified: 0 });
      expect(MutableRef.get(projection).pullRequestNumber).toBe(2);
      expect(MutableRef.get(projection).pullRequestUrl).toBe(
        "https://git.example.test/team/project/pull/2",
      );
    }).pipe(Effect.scoped, provideBuiltLayer(layer));
  });

  it.effect("serializes rapid visibility edits against the latest document", () => {
    const configPath = "/project/.pi/extensions/pi-cosmic-ui.json";
    const { layer, projection, documents } = serviceLayer({
      documents: { [configPath]: { footer: { hidden: [] } } },
    });
    return Effect.gen(function* () {
      const service = yield* CosmicUiService;
      yield* Effect.all(
        [
          service.setFooterVisibility("metrics", false),
          service.setFooterVisibility("session", false),
        ],
        { concurrency: "unbounded", discard: true },
      );
      expect(Arr.sort(MutableRef.get(projection).config?.footer.hidden ?? [], Str.Order)).toEqual([
        "metrics",
        "session",
      ]);
      const saved = decodeUnknownOrUndefined(SavedFooter)(documents.get(configPath)?.footer);
      expect(Arr.sort(saved?.hidden ?? [], Str.Order)).toEqual(["metrics", "session"]);
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect("publishes a committed config before honoring interruption", () =>
    Effect.gen(function* () {
      const commitStarted = yield* Deferred.make<void>();
      const releaseCommit = yield* Deferred.make<void>();
      const configPath = "/project/.pi/extensions/pi-cosmic-ui.json";
      const memory = makeInMemoryDocuments({
        [configPath]: { footer: { density: "comfortable" } },
      });
      const { layer, projection } = serviceLayer({ store: memory });

      yield* Effect.gen(function* () {
        const service = yield* CosmicUiService;
        memory.blockNextUpdateAtCommit(commitStarted, releaseCommit);
        const update = yield* service
          .updateFooterConfig({ density: "compact" })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(commitStarted);
        const saved = decodeUnknownOrUndefined(SavedFooter)(
          memory.documents.get(configPath)?.footer,
        );
        expect(saved?.density).toBe("compact");
        expect(MutableRef.get(projection).config?.footer.density).toBe("comfortable");

        const interruption = yield* Fiber.interrupt(update).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        expect(MutableRef.get(projection).config?.footer.density).toBe("comfortable");
        yield* Deferred.succeed(releaseCommit, undefined);
        yield* Fiber.join(interruption);

        expect(MutableRef.get(projection).config?.footer.density).toBe("compact");
      }).pipe(Effect.scoped, provideBuiltLayer(layer));
    }),
  );

  it.effect(
    "a revoked session keeps a masked config commit durable without republishing or repainting",
    () =>
      Effect.gen(function* () {
        const configPath = "/project/.pi/extensions/pi-cosmic-ui.json";
        const memory = makeInMemoryDocuments({
          [configPath]: { footer: { density: "comfortable" } },
        });
        let current = true;
        let changes = 0;
        const { layer, projection } = serviceLayer({
          store: memory,
          canPublish: () => current,
          onChange: () => {
            changes++;
          },
        });
        const committed = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const service = yield* CosmicUiService;
          memory.blockNextUpdateAtCommit(committed, release);
          const update = yield* service
            .updateFooterConfig({ density: "compact" })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(committed);
          current = false;
          resetProjection(projection);
          const reset = MutableRef.get(projection);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(update);
          expect(memory.documents.get(configPath)).toMatchObject({
            footer: { density: "compact" },
          });
          expect(MutableRef.get(projection)).toBe(reset);
          expect(changes).toBe(0);
        }).pipe(provideBuiltLayer(layer));
      }),
  );

  it.effect("polls on the Effect clock and recovers from failures", () => {
    let calls = 0;
    let failing = false;
    const { layer } = serviceLayer({
      exec: () => {
        calls++;
        return failing ? Promise.reject(new Error("unavailable")) : execOk("## main\n");
      },
      startPolling: true,
    });
    return Effect.gen(function* () {
      yield* CosmicUiService;
      yield* TestClock.adjust("1999 millis");
      expect(calls).toBe(0);
      yield* TestClock.adjust("1 millis");
      yield* yieldUntil(() => calls >= 1);
      expect(calls).toBe(1);

      failing = true;
      yield* TestClock.adjust("2 seconds");
      yield* yieldUntil(() => calls >= 2);
      failing = false;
      yield* TestClock.adjust("2 seconds");
      yield* yieldUntil(() => calls >= 3);
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect("repaints only Git results that change, including outside a repository", () => {
    let status = execResult("## main\n");
    let changes = 0;
    const { layer, projection } = serviceLayer({
      exec: () => Promise.resolve(status),
      onChange: () => void changes++,
    });
    return Effect.gen(function* () {
      const service = yield* CosmicUiService;
      yield* service.refreshGit(true);
      expect(MutableRef.get(projection).gitStatus).toMatchObject({ untracked: 0 });
      expect(changes).toBe(1);
      yield* service.refreshGit(true);
      expect(changes).toBe(1);

      status = execResult("## main\n?? new.ts\n");
      yield* service.refreshGit(true);
      expect(MutableRef.get(projection).gitStatus).toMatchObject({ untracked: 1 });
      expect(changes).toBe(2);

      status = execResult("", 128);
      yield* service.refreshGit(true);
      yield* service.refreshGit(true);
      expect(MutableRef.get(projection).gitStatus).toBeUndefined();
      expect(changes).toBe(3);
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect("backs off pull request polling until a lookup finds one", () => {
    let lookups = 0;
    let found = false;
    const { layer, projection } = serviceLayer({
      exec: (command) => {
        if (command !== "gh") return execOk("## main\n");
        lookups++;
        return found
          ? execOk('{"number":3,"url":"https://git.example.test/team/project/pull/3"}')
          : Promise.resolve(execResult("", 1));
      },
      startPolling: true,
    });
    const nextLookupAfter = (millis: number, expected: number) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(millis - 1);
        expect(lookups).toBe(expected - 1);
        yield* TestClock.adjust(1);
        yield* yieldUntil(() => lookups === expected);
      });
    return Effect.gen(function* () {
      yield* CosmicUiService;
      yield* nextLookupAfter(30_000, 1);
      yield* nextLookupAfter(60_000, 2);
      yield* nextLookupAfter(120_000, 3);
      found = true;
      yield* nextLookupAfter(120_000, 4);
      yield* yieldUntil(() => MutableRef.get(projection).pullRequestNumber === 3);
      yield* nextLookupAfter(30_000, 5);
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect("folds appended usage and refolds a replaced or shortened session", () => {
    let entries: SessionEntries = [usageEntry(10)];
    const contextRef = MutableRef.make(
      extensionContextFixture({
        cwd: "/project",
        mode: "tui",
        // Like Pi, each read copies the list but keeps the entry objects.
        sessionManager: { getCwd: () => "/project", getEntries: () => [...entries] },
      }),
    );
    const { layer, projection } = serviceLayer({ context: contextRef });
    const reconciled = Effect.gen(function* () {
      yield* (yield* CosmicUiService).reconcileUsage();
      return MutableRef.get(projection).totals.input;
    });
    return Effect.gen(function* () {
      expect(yield* reconciled).toBe(10);
      entries = [...entries, usageEntry(5)];
      expect(yield* reconciled).toBe(15);
      entries = [...entries, usageEntry(1, { usage: { ...nativeUsage(1), input: -1 } })];
      expect(yield* reconciled).toBe(15);

      entries = [usageEntry(3)];
      expect(yield* reconciled).toBe(3);
      entries = [usageEntry(7), usageEntry(1)];
      expect(yield* reconciled).toBe(8);
      entries = [usageEntry(2), usageEntry(2)];
      expect(yield* reconciled).toBe(4);
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect(
    "reconciles persisted usage on the Effect clock and keeps the last complete totals",
    () => {
      let entries: SessionEntries = [];
      let unreadable = false;
      let usageChanges = 0;
      let changes = 0;
      const contextRef = MutableRef.make(
        extensionContextFixture({
          cwd: "/project",
          mode: "tui",
          sessionManager: {
            getCwd: () => "/project",
            getEntries: () => {
              if (unreadable) throw new Error("session closed");
              return entries;
            },
          },
        }),
      );
      const { layer, projection } = serviceLayer({
        context: contextRef,
        startPolling: true,
        onUsageChange: () => void usageChanges++,
        onChange: () => void changes++,
      });
      const input = () => MutableRef.get(projection).totals.input;
      return Effect.gen(function* () {
        yield* CosmicUiService;
        entries = [usageEntry(10)];
        yield* TestClock.adjust("999 millis");
        expect(input()).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* yieldUntil(() => input() === 10);
        expect({ usageChanges, changes }).toEqual({ usageChanges: 1, changes: 1 });

        // An unreadable session, or one entry with unreadable usage, never replaces complete totals.
        unreadable = true;
        yield* TestClock.adjust("1 second");
        unreadable = false;
        entries = [usageEntry(10), usageEntry(5, { usage: { ...nativeUsage(5), input: -1 } })];
        yield* TestClock.adjust("1 second");
        expect(input()).toBe(10);
        expect(usageChanges).toBe(1);

        entries = [usageEntry(10), usageEntry(15)];
        yield* TestClock.adjust("1 second");
        yield* yieldUntil(() => input() === 25);
        expect(usageChanges).toBe(2);
      }).pipe(provideBuiltLayer(layer));
    },
  );

  it.effect("repairs a usage notification interrupted after its totals were published", () => {
    let entries: SessionEntries = [];
    let usageChanges = 0;
    let changes = 0;
    let interruptAtPublication: Fiber.Fiber<void> | undefined;
    const published = Deferred.makeUnsafe<void>();
    const contextRef = MutableRef.make(
      extensionContextFixture({
        cwd: "/project",
        mode: "tui",
        sessionManager: { getCwd: () => "/project", getEntries: () => entries },
      }),
    );
    const { layer, projection } = serviceLayer({
      context: contextRef,
      // The projection publishes through this check inside its uninterruptible commit, so an
      // interruption requested here lands exactly after the totals are published.
      canPublish: () => {
        const target = interruptAtPublication;
        interruptAtPublication = undefined;
        if (target) {
          target.interruptUnsafe();
          Deferred.doneUnsafe(published, Effect.void);
        }
        return true;
      },
      onUsageChange: () => void usageChanges++,
      onChange: () => void changes++,
    });
    return Effect.gen(function* () {
      const service = yield* CosmicUiService;
      entries = [usageEntry(10)];
      const interrupted = yield* service.reconcileUsage().pipe(Effect.forkChild);
      interruptAtPublication = interrupted;
      yield* Deferred.await(published);
      const exit = yield* Fiber.await(interrupted);
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(MutableRef.get(projection).totals.input).toBe(10);
      expect({ usageChanges, changes }).toEqual({ usageChanges: 0, changes: 0 });

      // Unchanged persisted totals still repair the invalidation and render that were skipped.
      yield* service.reconcileUsage();
      expect({ usageChanges, changes }).toEqual({ usageChanges: 1, changes: 1 });
      yield* service.reconcileUsage();
      expect({ usageChanges, changes }).toEqual({ usageChanges: 1, changes: 1 });
    }).pipe(provideBuiltLayer(layer));
  });

  it.effect("interrupts manually requested probes when the service scope closes", () => {
    let started = 0;
    let aborted = 0;
    const { layer } = serviceLayer({
      exec: (_command, _args, options) => {
        started++;
        return abortablePendingExec(options?.signal, () => {
          aborted++;
        });
      },
    });
    const program = Effect.gen(function* () {
      const service = yield* CosmicUiService;
      yield* service.refreshAll(true).pipe(Effect.forkScoped);
      yield* yieldUntil(() => started === 2);
    }).pipe(Effect.scoped, provideBuiltLayer(layer));
    return program.pipe(
      Effect.andThen(
        Effect.sync(() => {
          expect(started).toBe(2);
          expect(aborted).toBe(2);
        }),
      ),
    );
  });
});
