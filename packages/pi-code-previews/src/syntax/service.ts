import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { acquireProjectionOwnership } from "../shared/projection-ownership";
import { disposeShikiHighlighter, ShikiAdapter, type ShikiHighlighter } from "../boundary/shiki";
import { acquireSyntaxIngress } from "./ingress";
import { clearSyntaxProjection, publishSyntaxProjection, type CodePreviewSyntaxSnapshot } from "./projection";
import { discardShikiRenderCache } from "./render";

const PRELOADED_SHIKI_LANGUAGES = ["bash", "typescript", "tsx", "javascript", "jsx", "json", "markdown", "diff", "yaml"] as const;

type InitializationOutcome = "Completed" | "Interrupted";
type InitializationFlight = { readonly theme: string; readonly done: Deferred.Deferred<InitializationOutcome> };
type SyntaxState = {
  readonly highlighter: ShikiHighlighter | undefined;
  readonly theme: string | undefined;
  readonly generation: number;
  readonly initialization: InitializationFlight | undefined;
  readonly loadedLanguages: ReadonlySet<string>;
  readonly pendingLanguages: ReadonlySet<string>;
  readonly failedThemes: ReadonlySet<string>;
  readonly failedLanguages: ReadonlySet<string>;
  readonly statusVersion: number;
  readonly closed: boolean;
};
interface CodePreviewSyntaxServiceContract {
  readonly initialize: (theme: string) => Effect.Effect<void>;
}

const syntaxSnapshot = (current: SyntaxState): CodePreviewSyntaxSnapshot =>
  Object.freeze({
    theme: current.theme,
    highlighter: current.highlighter,
    loadedLanguages: Object.freeze([...current.loadedLanguages]),
    failedThemes: Object.freeze([...current.failedThemes]),
    failedLanguages: Object.freeze([...current.failedLanguages]),
    status: Object.freeze({
      initialized: current.highlighter !== undefined,
      loadedLanguages: current.loadedLanguages.size,
      pendingLanguages: current.pendingLanguages.size,
      statusVersion: current.statusVersion,
    }),
  });

const withoutEntry = (entries: ReadonlySet<string>, entry: string): ReadonlySet<string> => {
  if (!entries.has(entry)) return entries;
  const remaining = new Set(entries);
  remaining.delete(entry);
  return remaining;
};

const releaseHighlighter = (highlighter: ShikiHighlighter | undefined): Effect.Effect<void> => {
  if (!highlighter) return Effect.void;
  return Effect.sync(() => discardShikiRenderCache(highlighter)).pipe(Effect.andThen(disposeShikiHighlighter(highlighter)));
};

export class CodePreviewSyntaxService extends Context.Service<CodePreviewSyntaxService, CodePreviewSyntaxServiceContract>()(
  "pi-code-previews/syntax/service/CodePreviewSyntaxService",
) {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const adapter = yield* ShikiAdapter;
      const owner = yield* Effect.acquireRelease(
        Effect.sync(() => acquireProjectionOwnership("code-preview-syntax-projection")),
        (acquired) => Effect.sync(() => clearSyntaxProjection(acquired)),
      );
      const initial: SyntaxState = {
        highlighter: undefined,
        theme: undefined,
        generation: 0,
        initialization: undefined,
        loadedLanguages: new Set(),
        pendingLanguages: new Set(),
        failedThemes: new Set(),
        failedLanguages: new Set(),
        statusVersion: 0,
        closed: false,
      };
      const state = yield* Ref.make(initial);

      const publish = (current: SyntaxState) => publishSyntaxProjection(owner, syntaxSnapshot(current));
      publish(initial);

      // Apply a patch and publish its snapshot in the same Ref transaction.
      // Admission updates pending work without advancing the settled status version.
      const modify = <A>(transition: (current: SyntaxState) => readonly [A, Partial<SyntaxState>?], settled = true) =>
        Ref.modify(state, (current) => {
          const [value, patch] = transition(current);
          if (!patch) return [value, current];
          const next = { ...current, statusVersion: current.statusVersion + Number(settled), ...patch };
          publish(next);
          return [value, next];
        });

      const replace = (replacement?: { flight: InitializationFlight; next: ShikiHighlighter }) =>
        // The ingress serializes language requests. The adapter defers disposal until any
        // outstanding Shiki Promise settles, so replacement never waits for a stuck load.
        modify((current) => {
          const generation = current.generation + 1;
          if (!replacement) return [current.highlighter, { ...initial, generation, closed: true, statusVersion: current.statusVersion + 1 }];
          const { flight, next } = replacement;
          if (current.initialization !== flight) return [next];
          ingress.retireGeneration();
          return [
            current.highlighter,
            {
              highlighter: next,
              theme: flight.theme,
              generation,
              initialization: undefined,
              loadedLanguages: new Set(PRELOADED_SHIKI_LANGUAGES),
              pendingLanguages: new Set(),
              failedThemes: withoutEntry(current.failedThemes, flight.theme),
            },
          ];
        }).pipe(Effect.flatMap(releaseHighlighter));

      // Masked so a flight registered in state always reaches the handlers that settle its waiters,
      // and a created highlighter is always committed or released. Waiting on another flight and
      // creation stay interruptible.
      const initialize: (theme: string) => Effect.Effect<void> = Effect.fn("CodePreviewShiki.initialize")((theme: string) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const flight = { theme, done: yield* Deferred.make<InitializationOutcome>() };
            const decision = yield* modify<{ start: boolean; pending: InitializationFlight | undefined; wait?: true }>((current) => {
              const pending = current.initialization;
              if (current.closed) return [{ start: false, pending: undefined }];
              if (current.highlighter && current.theme === theme)
                return pending ? [{ start: false, pending }, { initialization: undefined }] : [{ start: false, pending }];
              if (pending?.theme === theme) return [{ start: false, pending, wait: true }];
              return [{ start: true, pending }, { initialization: flight }];
            }, false);
            const { pending } = decision;
            if (pending && decision.wait) {
              const outcome = yield* restore(Deferred.await(pending.done));
              if (outcome === "Interrupted") yield* restore(initialize(theme));
              return;
            }
            if (pending) yield* Deferred.succeed(pending.done, "Completed");
            if (!decision.start) return;

            // Remember even a superseded failure, without cancelling a newer flight.
            const failure = modify((current) => {
              const owned = current.initialization === flight;
              if (current.failedThemes.has(theme)) return owned ? [false, { initialization: undefined, statusVersion: current.statusVersion }] : [false];
              return [true, { ...(owned && { initialization: undefined }), failedThemes: new Set(current.failedThemes).add(theme) }];
            });
            yield* restore(Effect.suspend(() => adapter.create(theme, PRELOADED_SHIKI_LANGUAGES))).pipe(
              Effect.matchEffect({
                onSuccess: (next) => replace({ flight, next }),
                onFailure: () =>
                  failure.pipe(
                    Effect.flatMap((first) => (first ? Effect.logWarning("Shiki failed to initialize; code previews will use plain text.") : Effect.void)),
                  ),
              }),
              Effect.withSpan("pi-code-previews.shiki.initialize", { attributes: { operation: "initialize" } }),
              Effect.onExit((exit) => {
                if (Exit.isSuccess(exit)) return Deferred.succeed(flight.done, "Completed");
                return modify((current) => (current.initialization === flight ? [true, { initialization: undefined }] : [false])).pipe(
                  Effect.flatMap((owned) => {
                    if (!owned) return Deferred.succeed(flight.done, "Completed");
                    if (Exit.hasDies(exit)) return Deferred.failCause(flight.done, exit.cause);
                    return Deferred.succeed(flight.done, "Interrupted");
                  }),
                );
              }),
            );
          }),
        ),
      );

      const requestLanguage = Effect.fn("CodePreviewShiki.requestLanguage")(function* (language: string) {
        const admit = modify(
          (current) =>
            !current.highlighter || current.loadedLanguages.has(language) || current.pendingLanguages.has(language) || current.failedLanguages.has(language)
              ? [undefined]
              : [current.generation, { pendingLanguages: new Set(current.pendingLanguages).add(language) }],
          false,
        );
        yield* Effect.acquireUseRelease(
          admit,
          (generation) =>
            Ref.get(state).pipe(
              Effect.flatMap((current) =>
                current.generation === generation && current.highlighter ? adapter.loadLanguage(current.highlighter, language) : Effect.void,
              ),
              Effect.isSuccess,
            ),
          (generation, exit) =>
            modify((current) => {
              if (current.generation !== generation) return [undefined];
              const pendingLanguages = withoutEntry(current.pendingLanguages, language);
              if (Exit.isFailure(exit)) return [undefined, { pendingLanguages }];
              const key = exit.value ? "loadedLanguages" : "failedLanguages";
              return [undefined, { pendingLanguages, [key]: new Set(current[key]).add(language) }];
            }),
        );
      });

      const ingress = yield* acquireSyntaxIngress(owner, {
        initialize: (theme) => Ref.get(state).pipe(Effect.flatMap((current) => (current.failedThemes.has(theme) ? Effect.void : initialize(theme)))),
        language: requestLanguage,
      });

      yield* Effect.addFinalizer(() => ingress.shutdown.pipe(Effect.andThen(replace())));
      return CodePreviewSyntaxService.of({ initialize });
    }),
  );
}
