import assert from "node:assert/strict";
import { beforeEach, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import { capturedTelemetrySnapshot, deferredPromise, makeCapturedLogger, makeCapturedTracer, provideBuiltLayer } from "pi-cosmic-core/testing";
import { ShikiAdapter, ShikiBoundaryError, type ShikiAdapterContract, type ShikiHighlighter } from "../../src/boundary/shiki";
import { shikiHighlighterFixture } from "../support/shiki";
import { defaultCodePreviewSettings, setCodePreviewSettings } from "pi-tool-presentation/settings";
import { requestSyntaxInitialize, requestSyntaxLanguage, syntaxProjection } from "../../src/syntax/projection";
import { CodePreviewSyntaxService } from "../../src/syntax/service";
import { getShikiStatus } from "../../src/syntax/render";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";

const highlighter = (dispose: () => void = () => undefined) =>
  shikiHighlighterFixture({ dispose, codeToTokensBase: (code) => [[{ content: code, color: "#ffffff", offset: 0 }]] });

const syntaxLayer = (create: ShikiAdapterContract["create"], loadLanguage: ShikiAdapterContract["loadLanguage"] = () => Effect.void) =>
  CodePreviewSyntaxService.layer.pipe(Layer.provide(Layer.succeed(ShikiAdapter, ShikiAdapter.of({ create, loadLanguage }))));

/**
 * Runs each fiber resumption on demand so a test can interrupt between layer acquisition steps. A fiber yields after a few operations: enough for a resumed
 * continuation to make progress, and few enough to pause well inside a layer build. Tests check both, so a change in how Effect counts operations fails them
 * rather than leaving the window untested.
 */
const steppedScheduler = () => {
  const tasks: (() => void)[] = [];
  const step = (): boolean => {
    const task = tasks.shift();
    task?.();
    return task !== undefined;
  };
  const drain = (): void => {
    while (step());
  };
  const scheduler: Scheduler.Scheduler = {
    executionMode: "async",
    shouldYield: (fiber) => fiber.currentOpCount >= 8,
    makeDispatcher: () => ({
      scheduleTask: (task) => {
        tasks.push(task);
      },
      flush: drain,
    }),
  };
  return { scheduler, step, drain };
};

describe("session syntax service", () => {
  beforeEach(() => setCodePreviewSettings(defaultCodePreviewSettings));

  it.effect("shares initialization and captures a redacted resource span", () => {
    const captured = makeCapturedTracer();
    let created = 0;
    let disposed = 0;
    const layer = syntaxLayer(() =>
      Effect.yieldNow.pipe(
        Effect.andThen(
          Effect.sync(() => {
            created++;
            return highlighter(() => disposed++);
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* CodePreviewSyntaxService;
      yield* Effect.all([service.initialize("secret-theme-path"), service.initialize("secret-theme-path")], { concurrency: "unbounded" });
      assert.equal(created, 1);
      assert.equal(getShikiStatus().initialized, true);
      assert.ok(Arr.some(captured.spans, (span) => span.name === "pi-code-previews.shiki.initialize"));
      assert.equal(Fn.pipe(capturedTelemetrySnapshot(captured), Str.includes("secret-theme-path")), false);
    }).pipe(provideBuiltLayer(Layer.merge(layer, captured.layer)), Effect.ensuring(Effect.sync(() => assert.equal(disposed, 1))));
  });

  it.effect("rejects late initialization replacement and invokes language callbacks once", () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<ShikiHighlighter>();
      let firstDisposed = 0;
      let secondDisposed = 0;
      let languageLoads = 0;
      const layer = syntaxLayer(
        (theme) => (theme === "first" ? Deferred.await(first) : Effect.succeed(highlighter(() => secondDisposed++))),
        () => Effect.sync(() => languageLoads++),
      );
      yield* CodePreviewSyntaxService.use((service) =>
        Effect.gen(function* () {
          const old = yield* service.initialize("first").pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* service.initialize("second");
          yield* Deferred.succeed(
            first,
            highlighter(() => firstDisposed++),
          );
          yield* Fiber.join(old);
          assert.equal(firstDisposed, 1);
          assert.equal(syntaxProjection()?.theme, "second");
          let callbacks = 0;
          requestSyntaxLanguage("rust", () => callbacks++);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.equal(languageLoads, 1);
          assert.equal(callbacks, 1);
          assert.equal(syntaxProjection()?.loadedLanguages.includes("rust"), true);
          requestSyntaxLanguage("rust", () => callbacks++);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.equal(languageLoads, 1);
          assert.equal(callbacks, 2);
        }),
      ).pipe(provideBuiltLayer(layer));
      assert.equal(secondDisposed, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("logs only a redacted actionable Shiki degradation", () => {
    const captured = makeCapturedLogger();
    const layer = syntaxLayer(() => Effect.fail(ShikiBoundaryError.make({ operation: "initialize", message: "secret-theme /secret/path sk-secret" })));
    return CodePreviewSyntaxService.use((service) =>
      service.initialize("secret-theme").pipe(Effect.andThen(Effect.sync(() => assert.equal(getShikiStatus().initialized, false)))),
    ).pipe(
      provideBuiltLayer(Layer.merge(layer, captured.layer)),
      Effect.tap(() =>
        Effect.sync(() => {
          const telemetry = capturedTelemetrySnapshot(captured);
          assert.match(telemetry, /Shiki failed to initialize/);
          assert.equal(Fn.pipe(telemetry, Str.includes("secret-theme")), false);
          assert.equal(Fn.pipe(telemetry, Str.includes("secret/path")), false);
          assert.equal(Fn.pipe(telemetry, Str.includes("sk-secret")), false);
        }),
      ),
    );
  });

  it.effect("a creation defect propagates without blocking a same-theme retry", () => {
    const next = highlighter();
    let creates = 0;
    const layer = syntaxLayer(() => (++creates === 1 ? Effect.die(new Error("creation defect")) : Effect.succeed(next)));
    return CodePreviewSyntaxService.use((service) =>
      Effect.gen(function* () {
        assert.ok(Exit.hasDies(yield* Effect.exit(service.initialize("dark-plus"))));
        yield* service.initialize("dark-plus");
        assert.equal(syntaxProjection()?.highlighter, next);
      }),
    ).pipe(provideBuiltLayer(layer));
  });

  it.effect("a creation defect settles callers already waiting on that theme", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const layer = syntaxLayer(() => Deferred.await(release).pipe(Effect.andThen(Effect.die(new Error("creation defect")))));
      yield* CodePreviewSyntaxService.use((service) =>
        Effect.gen(function* () {
          const initialize = service.initialize("dark-plus").pipe(Effect.forkChild({ startImmediately: true }));
          const owner = yield* initialize;
          const waiter = yield* initialize;
          yield* Deferred.succeed(release, undefined);
          assert.ok(Exit.hasDies(yield* Fiber.await(owner)));
          assert.ok(Exit.hasDies(yield* Fiber.await(waiter)));
        }),
      ).pipe(provideBuiltLayer(layer));
    }),
  );

  it.effect("a language load defect releases the pending request for retry", () => {
    let loads = 0;
    const layer = syntaxLayer(
      () => Effect.succeed(highlighter()),
      () => (++loads === 1 ? Effect.die(new Error("load defect")) : Effect.void),
    );
    return CodePreviewSyntaxService.use((service) =>
      Effect.gen(function* () {
        yield* service.initialize("dark-plus");
        const request = Effect.callback<void>((resume) => requestSyntaxLanguage("rust", () => resume(Effect.void)));
        yield* request;
        assert.equal(getShikiStatus().pendingLanguages, 0);
        yield* request;
        assert.ok(syntaxProjection()?.loadedLanguages.includes("rust"));
      }),
    ).pipe(provideBuiltLayer(layer));
  });

  it.effect("an interrupted language load clears pending work without recording a failed grammar", () => {
    const layer = syntaxLayer(
      () => Effect.succeed(highlighter()),
      () => Effect.interrupt,
    );
    return CodePreviewSyntaxService.use((service) =>
      Effect.gen(function* () {
        yield* service.initialize("dark-plus");
        yield* Effect.callback<void>((resume) => requestSyntaxLanguage("rust", () => resume(Effect.void)));
        assert.equal(getShikiStatus().pendingLanguages, 0);
        assert.equal(syntaxProjection()?.failedLanguages.includes("rust"), false);
      }),
    ).pipe(provideBuiltLayer(layer));
  });

  it.effect("interrupted initialization clears its flight and permits retry", () => {
    let interrupted = 0;
    let creates = 0;
    return Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const layer = syntaxLayer(() => {
        creates++;
        return creates === 1
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(() => interrupted++)))
          : Effect.succeed(highlighter());
      });
      yield* CodePreviewSyntaxService.use((service) =>
        Effect.gen(function* () {
          const first = yield* service.initialize("dark-plus").pipe(Effect.forkScoped);
          yield* Deferred.await(started);
          yield* Fiber.interrupt(first);
          yield* service.initialize("dark-plus");
          assert.equal(creates, 2);
          assert.equal(interrupted, 1);
          assert.equal(getShikiStatus().initialized, true);
        }),
      ).pipe(provideBuiltLayer(layer));
    }).pipe(Effect.scoped);
  });

  it.effect("cancellation at initialization admission never strands a later caller", () =>
    Effect.gen(function* () {
      for (let boundary = 0; boundary < 100; boundary++) {
        yield* CodePreviewSyntaxService.use((service) =>
          Effect.gen(function* () {
            const owner = yield* service.initialize("dark-plus").pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 16), Effect.forkScoped);
            for (let step = 0; step < boundary; step++) yield* Effect.yieldNow;
            yield* Fiber.interrupt(owner);
            const completed = yield* Deferred.make<void>();
            yield* service.initialize("dark-plus").pipe(Effect.andThen(Deferred.succeed(completed, undefined)), Effect.forkScoped);
            for (let step = 0; step < 10; step++) yield* Effect.yieldNow;
            assert.equal(yield* Deferred.isDone(completed), true, `stranded at admission boundary ${boundary}`);
          }),
        ).pipe(provideBuiltLayer(syntaxLayer(() => Effect.succeed(highlighter()))));
      }
    }).pipe(Effect.scoped),
  );

  it.effect("bounds duplicate language ingress and isolates invalidation failures", () => {
    const requests = 200;
    let callbacks = 0;
    let languageLoads = 0;
    return Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const layer = syntaxLayer(
        () => Effect.succeed(highlighter()),
        () => {
          languageLoads++;
          return Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)));
        },
      );
      yield* CodePreviewSyntaxService.use((service) =>
        Effect.gen(function* () {
          yield* service.initialize("dark-plus");
          for (let index = 0; index < requests; index++)
            requestSyntaxLanguage(
              "rust",
              index === 0
                ? () => {
                    throw new Error("host callback failure");
                  }
                : () => callbacks++,
            );
          yield* Deferred.await(started);
          assert.ok(callbacks > 0, "overflow callbacks should invalidate immediately");
          yield* Deferred.succeed(release, undefined);
          for (let attempt = 0; attempt < 20; attempt++) yield* Effect.yieldNow;
          assert.equal(languageLoads, 1);
          assert.equal(callbacks, requests - 1);
          assert.equal(syntaxProjection()?.loadedLanguages.includes("rust"), true);
        }),
      ).pipe(provideBuiltLayer(layer));
    }).pipe(Effect.scoped);
  });

  it.effect("rejects syntax requests safely after ingress has closed", () => {
    let callbacks = 0;
    return CodePreviewSyntaxService.use(() => Effect.void).pipe(
      provideBuiltLayer(syntaxLayer(() => Effect.succeed(highlighter()))),
      Effect.andThen(
        Effect.sync(() => {
          requestSyntaxInitialize("dark-plus", () => callbacks++);
          requestSyntaxLanguage("rust", () => callbacks++);
          requestSyntaxInitialize("dark-plus", () => {
            throw new Error("closed callback failure");
          });
          assert.equal(callbacks, 0);
        }),
      ),
    );
  });

  it.effect("preserves the working highlighter when theme replacement fails", () => {
    let oldDisposed = 0;
    const old = highlighter(() => oldDisposed++);
    const layer = syntaxLayer((theme) =>
      theme === "old" ? Effect.succeed(old) : Effect.fail(ShikiBoundaryError.make({ operation: "initialize", message: "expected failure" })),
    );
    return CodePreviewSyntaxService.use((service) =>
      Effect.gen(function* () {
        yield* service.initialize("old");
        yield* service.initialize("bad");
        const after = syntaxProjection();
        assert.equal(after?.highlighter, old);
        assert.equal(after?.theme, "old");
        assert.equal(oldDisposed, 0);
      }),
    ).pipe(provideBuiltLayer(layer), Effect.ensuring(Effect.sync(() => assert.equal(oldDisposed, 1))));
  });

  it.effect("isolates throwing disposers while transferring replacement ownership", () => {
    const captured = makeCapturedLogger();
    let oldDisposeAttempts = 0;
    let nextDisposeAttempts = 0;
    const old = highlighter(() => {
      oldDisposeAttempts++;
      throw new Error("third-party disposal failed");
    });
    const next = highlighter(() => nextDisposeAttempts++);
    const layer = Layer.merge(
      syntaxLayer((theme) => Effect.succeed(theme === "old" ? old : next)),
      captured.layer,
    );
    return Effect.gen(function* () {
      yield* CodePreviewSyntaxService.use((service) =>
        Effect.gen(function* () {
          yield* service.initialize("old");
          yield* service.initialize("next");
          assert.equal(syntaxProjection()?.highlighter, next);
          assert.equal(syntaxProjection()?.theme, "next");
        }),
      ).pipe(provideBuiltLayer(layer));
      assert.equal(oldDisposeAttempts, 1);
      assert.equal(nextDisposeAttempts, 1);
      assert.match(capturedTelemetrySnapshot(captured), /failed to dispose cleanly/);
    });
  });

  it.effect("replaces a theme during a pending language load and releases the old highlighter only after settlement", () =>
    Effect.gen(function* () {
      const started = deferredPromise();
      const release = deferredPromise();
      const disposed = yield* Deferred.make<void>();
      const old = shikiHighlighterFixture({
        loadLanguage: () => {
          started.resolve();
          return release.promise;
        },
        dispose: () => Deferred.doneUnsafe(disposed, Effect.void),
      });
      const layer = syntaxLayer((theme) => Effect.succeed(theme === "old" ? old : highlighter()), ShikiAdapter.live.loadLanguage);
      yield* CodePreviewSyntaxService.use((service) =>
        Effect.gen(function* () {
          yield* service.initialize("old");
          const refreshed = deferredPromise();
          requestSyntaxLanguage("rust", () => refreshed.resolve());
          yield* Effect.promise(() => started.promise);
          const replacement = yield* service.initialize("new").pipe(Effect.forkScoped);
          for (let i = 0; i < 20 && !replacement.pollUnsafe(); i++) yield* Effect.yieldNow;
          const themeDuringLoad = syntaxProjection()?.theme;
          const disposedDuringLoad = yield* Deferred.isDone(disposed);
          release.resolve();
          yield* Fiber.join(replacement);
          yield* Effect.promise(() => refreshed.promise);
          assert.equal(themeDuringLoad, "new");
          assert.equal(disposedDuringLoad, false);
          yield* Deferred.await(disposed);
          assert.equal(syntaxProjection()?.loadedLanguages.includes("rust"), false);
        }),
      ).pipe(provideBuiltLayer(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("a theme switch frees the syntax worker without replaying an obsolete queued theme", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const loaded = yield* Deferred.make<void>();
      const layer = syntaxLayer(
        () => Effect.succeed(highlighter()),
        (_, language) => (language === "rust" ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)) : Effect.void),
      );
      yield* CodePreviewSyntaxService.use((service) =>
        Effect.gen(function* () {
          yield* service.initialize("old");
          requestSyntaxLanguage("rust");
          yield* Deferred.await(started);
          requestSyntaxInitialize("middle");
          yield* service.initialize("middle");
          yield* service.initialize("latest");
          requestSyntaxLanguage("python", () => Deferred.doneUnsafe(loaded, Effect.void));
          yield* Deferred.await(loaded);
          assert.equal(syntaxProjection()?.theme, "latest");
          assert.ok(syntaxProjection()?.loadedLanguages.includes("python"));
        }),
      ).pipe(provideBuiltLayer(layer));
    }),
  );

  it.effect("interrupts a non-settling language load before disposing and completing shutdown", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const events: string[] = [];
      let disposeAttempts = 0;
      const layer = syntaxLayer(
        () =>
          Effect.succeed(
            highlighter(() => {
              disposeAttempts++;
              events.push("dispose");
            }),
          ),
        () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(() => events.push("language-stopped")))),
      );
      const session = yield* CodePreviewSyntaxService.use((service) =>
        Effect.gen(function* () {
          yield* service.initialize("dark-plus");
          requestSyntaxLanguage("rust", () => events.push("retired-invalidation"));
          yield* Deferred.await(started);
        }),
      ).pipe(provideBuiltLayer(layer), Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Fiber.join(session);
      assert.deepEqual(events, ["language-stopped", "dispose"]);
      assert.equal(disposeAttempts, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("a finalized session never creates a highlighter it would not dispose", () => {
    let creates = 0;
    const layer = syntaxLayer(() =>
      Effect.sync(() => {
        creates++;
        return highlighter();
      }),
    );
    return Effect.gen(function* () {
      const retained = yield* CodePreviewSyntaxService.use((service) => Effect.succeed(service)).pipe(provideBuiltLayer(layer));
      yield* retained.initialize("dark-plus");
      assert.equal(creates, 0);
    });
  });

  it.effect("an interrupted session startup never leaves an orphaned syntax projection", () =>
    Effect.gen(function* () {
      const stepped = steppedScheduler();
      const scope = yield* Scope.make();
      const build = yield* Layer.buildWithScope(
        syntaxLayer(() => Effect.succeed(highlighter())),
        scope,
      ).pipe(Effect.provideService(Scheduler.Scheduler, stepped.scheduler), Effect.forkDetach({ startImmediately: true }));
      for (let steps = 0; syntaxProjection() === undefined; steps++) {
        assert.ok(steps < 10_000, "the stepped build made no progress");
        assert.equal(stepped.step(), true);
      }
      assert.equal(build.pollUnsafe(), undefined, "the stepped build didn't pause");

      const interrupted = yield* Fiber.interrupt(build).pipe(Effect.forkChild({ startImmediately: true }));
      stepped.drain();
      yield* Fiber.join(interrupted);
      assert.equal(Exit.hasInterrupts(yield* Fiber.await(build)), true);
      yield* Scope.close(scope, Exit.void);
      assert.equal(syntaxProjection(), undefined);
    }),
  );
});
