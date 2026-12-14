import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Arr from "effect/Array";
import * as ByteSize from "effect/ByteSize";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Types from "effect/Types";
import { invokeHostCallback } from "../host/session.ts";

export const piHostLoggerLayer = Logger.layer([Logger.tracerLogger]);

interface PiHostLogTarget {
  readonly agentDirectory: () => string;
  readonly packageName: string;
}

const MAX_HOST_LOG_BYTES = 1_000_000;
// Logging is synchronous. Bound both the backlog and each JSON record, never a partial line.
const MAX_QUEUED_LINES = 256;
const MAX_LINE_CHARS = 16_384;

const rotateHostLog = Effect.fn("PiHostLogger.rotate")(
  function* (fs: FileSystem.FileSystem, logPath: string) {
    const info = yield* fs.stat(logPath);
    if (ByteSize.toBigInt(info.size) < BigInt(MAX_HOST_LOG_BYTES)) return;
    const previous = `${logPath}.1`;
    yield* fs.remove(previous).pipe(Effect.ignore);
    yield* fs.rename(logPath, previous);
    yield* fs.chmod(previous, 0o600);
  },
  (effect) => Effect.ignoreCause(effect),
);

const prepareHostLog = Effect.fn("PiHostLogger.prepare")(function* (target: PiHostLogTarget) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const agentDirectory = yield* Effect.try(target.agentDirectory);
  const directory = path.join(agentDirectory, "logs");
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const logPath = path.join(directory, `${target.packageName}.jsonl`);
  yield* rotateHostLog(fs, logPath);
  return { fs, logPath };
});

const writeHostLogs = Effect.fn("PiHostLogger.write")(
  function* (target: PiHostLogTarget, lines: Queue.Dequeue<string, Cause.Done>, takeLoss: () => boolean) {
    yield* Queue.peek(lines);
    const { fs, logPath } = yield* prepareHostLog(target);
    const file = yield* fs.open(logPath, { flag: "a+", mode: 0o600 });
    const encoder = new TextEncoder();
    while (true) {
      const batch = yield* Queue.takeAll(lines);
      const warning = takeLoss() ? '{"level":"WARN","message":"Host log backlog overflowed; some records were dropped."}\n' : "";
      yield* file.writeAll(encoder.encode(`${Arr.join(batch, "\n")}\n${warning}`)).pipe(Effect.ignore);
    }
  },
  (effect) => effect.pipe(Effect.scoped, Effect.ignoreCause),
);

const makePiHostFileLogger = Effect.fn("PiHostLogger.make")(function* (target: PiHostLogTarget) {
  const lines = yield* Queue.dropping<string, Cause.Done>(MAX_QUEUED_LINES);
  let lost = false;
  const writer = yield* writeHostLogs(target, lines, () => {
    const report = lost;
    lost = false;
    return report;
  }).pipe(Effect.ensuring(Queue.shutdown(lines)), Effect.forkScoped);
  // End admission and drain before the scope can interrupt the writer, even during first open.
  yield* Effect.addFinalizer(() => Queue.end(lines).pipe(Effect.andThen(Fiber.await(writer))));
  return Logger.map(Logger.formatJson, (line) => {
    const bounded = line.length > MAX_LINE_CHARS ? '{"level":"WARN","message":"Oversized host log record omitted."}' : line;
    if (!Queue.offerUnsafe(lines, bounded)) lost = true;
  });
});

export const piHostFileLoggerLayer = (target: PiHostLogTarget): Layer.Layer<never> =>
  Logger.layer([Logger.tracerLogger, makePiHostFileLogger(target)]).pipe(Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)));

declare const PiManagedRuntimeRuntimeError: unique symbol;

export interface ForwardedAbortSignal {
  /** Aborts when the source aborts, including when it already had or its listener failed. */
  readonly signal: AbortSignal;
  /** Removes the source listener; idempotent. */
  readonly release: () => void;
}

/**
 * Forwards a host abort signal to a signal this caller owns. The listener is installed before the initial aborted state is read, so an abort in between is not
 * missed; a host signal that throws counts as aborted.
 */
export const forwardAbortSignal = (source: AbortSignal): ForwardedAbortSignal => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  let removePending = true;
  const release = () => {
    if (!removePending) return;
    removePending = false;
    invokeHostCallback(() => source.removeEventListener("abort", abort), undefined);
  };
  try {
    source.addEventListener("abort", abort, { once: true });
    if (source.aborted) {
      controller.abort();
      release();
    }
  } catch {
    controller.abort();
    release();
  }
  return { signal: controller.signal, release };
};

export function makePiRuntime<R, E>(applicationLayer: Layer.Layer<R, E>, log?: PiHostLogTarget): ManagedRuntime.ManagedRuntime<R, E> {
  const loggerLayer = log ? piHostFileLoggerLayer(log) : piHostLoggerLayer;
  // The logger must cover both Layer construction and host operations run after startup.
  return ManagedRuntime.make(applicationLayer.pipe(Layer.provideMerge(loggerLayer)));
}

export interface ManagedEffectRuntime<R, RuntimeError = unknown> {
  readonly [PiManagedRuntimeRuntimeError]?: Types.Covariant<RuntimeError>;
  readonly run: <A, E>(effect: Effect.Effect<A, E, R>, signal?: AbortSignal) => Promise<A>;
  readonly fork: <A, E>(effect: Effect.Effect<A, E, R>, signal?: AbortSignal) => Fiber.Fiber<A, E | RuntimeError>;
  readonly dispose: () => Promise<void>;
}

export type PiManagedRuntime<R, RuntimeError = unknown> = ManagedEffectRuntime<R, RuntimeError>;

/** Gives a host boundary an idempotent close and forwards its callers' cancellation. */
export function manageEffectRuntime<R, E>(runtime: ManagedRuntime.ManagedRuntime<R, E>, log?: PiHostLogTarget): ManagedEffectRuntime<R, E> {
  let disposal: Promise<void> | undefined;
  // Effect evaluates the synchronous prefix before inspecting its RunOptions signal.
  // Reject here, before even a lazy Layer build; forwarding itself can re-enter disposal.
  const admit = (signal?: AbortSignal) => {
    if (disposal) return false;
    const owned = signal ? forwardAbortSignal(signal) : undefined;
    if (!disposal && !owned?.signal.aborted) return owned;
    owned?.release();
    return false;
  };
  return {
    run: (effect, signal) => {
      const owned = admit(signal);
      if (owned === false) return Effect.runPromise(Effect.interrupt);
      const result = runtime.runPromise(effect, owned ? { signal: owned.signal } : undefined);
      return owned ? result.finally(owned.release) : result;
    },
    fork: (effect, signal) => {
      const owned = admit(signal);
      if (owned === false) return Effect.runFork(Effect.interrupt);
      const fiber = runtime.runFork(effect, owned ? { signal: owned.signal } : undefined);
      if (owned) fiber.addObserver(owned.release);
      return fiber;
    },
    dispose: () => {
      if (!disposal) {
        const closing = Promise.resolve().then(() => runtime.dispose());
        disposal = log ? closing.catch(() => reportDisposalFailure(log).then(() => closing)) : closing;
      }
      return disposal;
    },
  };
}

// The scoped writer already closed. Append one fixed record without waiting on another queue's finalizer.
const reportDisposalFailure = (log: PiHostLogTarget) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(Layer.merge(NodeFileSystem.layer, NodePath.layer));
      const { fs, logPath } = yield* prepareHostLog(log).pipe(Effect.provide(context));
      yield* fs.writeFileString(logPath, '{"level":"WARN","message":"pi-cosmic-core.runtime.dispose failed: rejection."}\n', { flag: "a", mode: 0o600 });
    }).pipe(Effect.scoped, Effect.timeoutOption("1 second"), Effect.ignoreCause),
  );

export function makePiManagedRuntime<R, E>(applicationLayer: Layer.Layer<R, E>, log?: PiHostLogTarget): PiManagedRuntime<R, E> {
  return manageEffectRuntime(makePiRuntime(applicationLayer, log), log);
}
