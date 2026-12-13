import type { ExtensionAPI, ExtensionContext, MessageRenderer, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen, getKeybindings, type Terminal } from "@earendil-works/pi-tui";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import { lookupToolRenderers } from "pi-tool-presentation";
import { findOrUndefined } from "pi-cosmic-core/array";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { hasCustomSurface, openOwnedSurface } from "pi-cosmic-ui/boundary/host-surface";
import { subagentErrorCode, userFailureText, type SubagentError } from "../run/errors.ts";
import * as Runs from "../run/model.ts";
import { SubagentService } from "../run/service.ts";
import type { SubagentTranscriptEvent } from "../run/transcript.ts";
import { SessionTranscript } from "../ui/session-transcript.ts";
import { SubagentSessionView, type SessionViewOptions } from "../ui/session-view.ts";

const SPINNER_REFRESH = "160 millis";
const WATCH_RETRY = { schedule: Schedule.spaced("2 seconds"), times: 5 } as const;

export interface SubagentSessionViewOptions {
  readonly ctx: ExtensionContext;
  readonly events: ExtensionAPI["events"];
  readonly runId: string;
  /** When present the view owns a second display, not a surface in the parent Pi. */
  readonly terminal?: Terminal | undefined;
  readonly projection: () => Runs.SubagentProjection;
  readonly subscribeProjection: (listener: () => void) => () => void;
  readonly isCurrent: () => boolean;
  readonly messageRenderer: (customType: string) => MessageRenderer | undefined;
  /** Renderers for the tools only a child registers, which no session owner can be asked for. */
  readonly childToolRenderers: (name: string) => ToolRenderers | undefined;
}

/**
 * Opens a run's session as a screen in the root's own Pi and resolves when the user leaves it. The root stays the run's only owner: the screen watches the
 * conversation the service shows it, and what the user types goes through the same send, resume, and interrupt the Activity actions use. Nothing here survives
 * the screen: closing it ends the watch.
 */
export const openSubagentSessionView = Effect.fn("SubagentSessionView.open")(function* (options: SubagentSessionViewOptions) {
  const { ctx, runId } = options;
  if (!options.terminal && !hasCustomSurface(ctx)) return;
  const service = yield* SubagentService;
  const currentRun = () => findOrUndefined(options.projection().runs, (run) => run.id === runId);
  const rendererCache = new Map<string, ToolRenderers>();
  const toolRenderers = (name: string): ToolRenderers | undefined => {
    const cached = rendererCache.get(name) ?? options.childToolRenderers(name) ?? lookupToolRenderers(options.events, name);
    if (cached) rendererCache.set(name, cached);
    return cached;
  };

  // Queue lazy commands rather than starting effects from the UI's synchronous callbacks.
  const actions = yield* Queue.unbounded<Effect.Effect<void>>();
  const offer = (action: Effect.Effect<void>) => {
    Queue.offerUnsafe(actions, action);
  };
  const watching = yield* FiberHandle.make<void, never>();
  let view: SubagentSessionView | undefined;
  let transcript: SessionTranscript | undefined;
  let render: (() => void) | undefined;
  const requestRender = () => render?.();
  // Each watch has a generation, so an event of a replaced watch can't draw over its successor.
  let watchGeneration = 0;
  let watchedPid: number | undefined;
  let now = yield* Clock.currentTimeMillis;

  const onTranscript = (generation: number) => (event: SubagentTranscriptEvent) => {
    if (generation !== watchGeneration || !transcript || !view) return;
    if (event.type === "snapshot") {
      transcript.reset(event.messages, event.live);
      view.markLoaded();
    } else if (event.type === "queue_cleared") view.clearSteering();
    else if (event.type === "gap" || transcript.apply(event.value) === "stale") offer(watch);
    requestRender();
  };
  const watch = Effect.suspend(() => {
    const generation = ++watchGeneration;
    watchedPid = currentRun()?.pid;
    return FiberHandle.run(
      watching,
      Effect.scoped(service.watchTranscript(runId, onTranscript(generation)).pipe(Effect.andThen(Effect.never))).pipe(
        Effect.retry(WATCH_RETRY),
        Effect.catch(() =>
          Effect.sync(() => {
            if (generation === watchGeneration) view?.setNotice("Couldn't load this conversation");
          }),
        ),
      ),
    ).pipe(Effect.asVoid);
  });

  const report = (restoreDraft?: () => void) => (error: SubagentError) =>
    Effect.sync(() => {
      restoreDraft?.();
      view?.setNotice(
        subagentErrorCode(error) === "run_control_changed"
          ? restoreDraft
            ? "Not sent: subagent changed. Review before retrying."
            : "Subagent changed. Check its state and try again."
          : userFailureText(error),
      );
    });
  const submit = (text: string, expected: Runs.SubagentControlExpectation) => {
    if (Runs.isResumableRunState(expected.state)) return Effect.asVoid(service.resume(runId, text, expected));
    return service.send(runId, text, expected).pipe(
      Effect.asVoid,
      Effect.catch((error) => {
        // Only definitely refused guidance can follow the same assignment into completion.
        // Recheck the finished state under the resume lock, too.
        const code = subagentErrorCode(error);
        const latest = currentRun();
        return (code === "run_control_changed" || code === "agent_unavailable") &&
          expected.state === "running" &&
          latest &&
          latest.assignmentEpoch === expected.assignmentEpoch &&
          latest.sessionId === expected.sessionId &&
          Runs.isTerminalRunState(latest.state)
          ? Effect.asVoid(service.resume(runId, text, Runs.captureSubagentControlExpectation(latest)))
          : Effect.fail(error);
      }),
    );
  };
  const projection = Effect.suspend(() => {
    const run = currentRun();
    if (run?.state === "paused") view?.clearSteering();
    // A resume gives the run a new process, whose conversation needs a new watch.
    return run?.pid !== undefined && run.pid !== watchedPid ? watch : Effect.sync(requestRender);
  });

  const unsubscribe = options.subscribeProjection(() => offer(projection));
  yield* Effect.addFinalizer(() => Effect.sync(() => invokeHostCallback(unsubscribe, undefined)));
  yield* Queue.take(actions).pipe(Effect.flatten, Effect.forever, Effect.forkScoped);
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.sleep(SPINNER_REFRESH).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.map((time) => {
          now = time;
          const run = currentRun();
          if (run && Runs.isActiveRunState(run.state)) requestRender();
        }),
      ),
    ),
  );

  type Screen = Pick<SessionViewOptions, "tui" | "theme" | "keybindings" | "getHeight">;
  const mount = ({ finish, ...screen }: Screen & { readonly finish: (value: undefined) => void }) => {
    const { tui } = screen;
    render = () => invokeHostCallback(() => tui.requestRender(), undefined);
    transcript = new SessionTranscript({ tui, cwd: currentRun()?.cwd ?? ctx.cwd, toolRenderers, messageRenderer: options.messageRenderer });
    view = new SubagentSessionView({
      ...screen,
      getNow: () => now,
      transcript,
      getRun: currentRun,
      onSubmit: (text, run, restoreDraft) => {
        const expected = Runs.captureSubagentControlExpectation(run);
        offer(Effect.suspend(() => submit(text, expected)).pipe(Effect.catch(report(restoreDraft))));
      },
      onInterrupt: (run) => {
        const expected = Runs.captureSubagentControlExpectation(run);
        offer(
          Effect.suspend(() => service.interrupt(runId, expected)).pipe(
            Effect.map(() => view?.clearSteering()),
            Effect.catch(report()),
          ),
        );
      },
      onLeave: () => finish(undefined),
    });
    offer(watch);
    return view;
  };
  const terminal = options.terminal;
  if (!terminal) {
    yield* openOwnedSurface<undefined>(ctx, { placement: "screen", closedValue: undefined, isCurrent: options.isCurrent, create: mount }).pipe(Effect.ignore);
    return;
  }
  // Both screens use the same editor, transcript and service. The pane owns only this
  // TUI and its scoped watch; closing it must never interrupt the writer.
  const left = yield* Deferred.make<void>();
  const tui = new TuiMainScreen(terminal);
  const screen = mount({
    tui,
    theme: ctx.ui.theme,
    keybindings: getKeybindings(),
    getHeight: () => terminal.rows,
    finish: () => {
      Deferred.doneUnsafe(left, Effect.void);
    },
  });
  tui.addChild(screen);
  tui.setFocus(screen);
  yield* Effect.addFinalizer(() => Effect.sync(() => tui.stop()));
  tui.start();
  yield* Deferred.await(left);
}, Effect.scoped);
