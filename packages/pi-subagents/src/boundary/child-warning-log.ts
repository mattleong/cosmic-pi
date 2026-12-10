import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { makeSynchronousIngress } from "pi-cosmic-core/coordination/synchronous-ingress";
import { JsonDocumentStore, type JsonObject } from "pi-cosmic-core/platform/json-document";
import { nodePath as path } from "pi-cosmic-core/platform/node-builtins";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { SUBAGENT_WRITE_INTENTS, type SubagentWriteIntent } from "../domain/routing.ts";
import { sanitizeDiagnosticText } from "../run/state.ts";
import { CHILD_WARNING_LOG_FILE, SUBAGENT_STATE_ROOT } from "./private-state.ts";

/** The record keeps this many warnings, dropping the oldest. */
export const MAX_CHILD_WARNINGS = 200;
/** Each stored warning's text is cut to this many characters. */
export const MAX_CHILD_WARNING_TEXT_CHARS = 2_000;
const MAX_ID_CHARS = 128;
const MAX_ROUTE_FIELD_CHARS = 256;
const MAX_CWD_CHARS = 1_024;
/** Warnings waiting for the writer; more are dropped with a diagnostic. */
const PENDING_WARNINGS = 32;

/** A child's warning and the facts about its run, as the root saw them when it arrived. */
export interface ChildWarningReport {
  readonly at: number;
  readonly runId: string;
  readonly profile?: string | undefined;
  readonly agent?: string | undefined;
  readonly model: string;
  readonly effort: string;
  readonly routeSource?: string | undefined;
  readonly candidateIndex?: number | undefined;
  readonly writeIntent: SubagentWriteIntent;
  readonly writerWorkspaceMode?: string | undefined;
  readonly depth: number;
  readonly cwd: string;
  readonly warning: string;
}

const boundedText = (maximum: number) => Schema.String.check(Schema.isMaxLength(maximum));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** One stored warning. Every text field is sanitized, redacted, and bounded before it is saved. */
export const ChildWarningEntry = Schema.Struct({
  /** ISO 8601 UTC time the root received the warning. */
  at: boundedText(64),
  /** The root Pi session the run belonged to. */
  session: Schema.optionalKey(boundedText(MAX_ID_CHARS)),
  runId: boundedText(MAX_ID_CHARS),
  profile: Schema.optionalKey(boundedText(MAX_ID_CHARS)),
  agent: Schema.optionalKey(boundedText(MAX_ID_CHARS)),
  model: boundedText(MAX_ROUTE_FIELD_CHARS),
  effort: boundedText(MAX_ID_CHARS),
  routeSource: Schema.optionalKey(boundedText(MAX_ID_CHARS)),
  candidateIndex: Schema.optionalKey(count),
  writeIntent: Schema.Literals(SUBAGENT_WRITE_INTENTS),
  writerWorkspaceMode: Schema.optionalKey(boundedText(MAX_ID_CHARS)),
  depth: count,
  cwd: boundedText(MAX_CWD_CHARS),
  warning: boundedText(MAX_CHILD_WARNING_TEXT_CHARS),
});
export type ChildWarningEntry = typeof ChildWarningEntry.Type;

const decodeEntry = Schema.decodeUnknownOption(ChildWarningEntry);
const encodeEntry = Schema.encodeSync(ChildWarningEntry);

export const childWarningLogPath = (agentDirectory: string): string =>
  path.join(agentDirectory, SUBAGENT_STATE_ROOT, CHILD_WARNING_LOG_FILE);

/** The stored warnings, oldest first. An entry that no longer decodes is dropped, not the record. */
const storedEntries = (document: JsonObject): ReadonlyArray<ChildWarningEntry> => {
  const warnings = document["warnings"];
  return Arr.isArray(warnings)
    ? Arr.flatMap(warnings, (entry) => Option.toArray(decodeEntry(entry)))
    : [];
};

// Whole escape sequences go first, so an OSC title or hyperlink leaves no payload behind.
const clean = (value: string, maximum: number): string =>
  sanitizeDiagnosticText(stripTerminalControls(value), maximum);
const cleanOptional = (value: string | undefined, maximum: number): string | undefined =>
  value === undefined || value === "" ? undefined : clean(value, maximum);
const nonNegative = (value: number): number =>
  Number.isSafeInteger(value) && value > 0 ? value : 0;

/**
 * The stored form of a report. Terminal controls and line breaks become spaces, and credentials
 * the shared diagnostic redaction recognizes are replaced before anything reaches the file.
 */
export const childWarningEntry = (
  report: ChildWarningReport,
  session: string | undefined,
): ChildWarningEntry => {
  const optional = {
    session: cleanOptional(session, MAX_ID_CHARS),
    profile: cleanOptional(report.profile, MAX_ID_CHARS),
    agent: cleanOptional(report.agent, MAX_ID_CHARS),
    routeSource: cleanOptional(report.routeSource, MAX_ID_CHARS),
    writerWorkspaceMode: cleanOptional(report.writerWorkspaceMode, MAX_ID_CHARS),
  };
  return {
    at: DateTime.formatIso(DateTime.makeUnsafe(report.at)),
    ...(optional.session !== undefined && { session: optional.session }),
    runId: clean(report.runId, MAX_ID_CHARS),
    ...(optional.profile !== undefined && { profile: optional.profile }),
    ...(optional.agent !== undefined && { agent: optional.agent }),
    model: clean(report.model, MAX_ROUTE_FIELD_CHARS),
    effort: clean(report.effort, MAX_ID_CHARS),
    ...(optional.routeSource !== undefined && { routeSource: optional.routeSource }),
    ...(report.candidateIndex !== undefined && {
      candidateIndex: nonNegative(report.candidateIndex),
    }),
    writeIntent: report.writeIntent,
    ...(optional.writerWorkspaceMode !== undefined && {
      writerWorkspaceMode: optional.writerWorkspaceMode,
    }),
    depth: nonNegative(report.depth),
    cwd: clean(report.cwd, MAX_CWD_CHARS),
    warning: clean(report.warning, MAX_CHILD_WARNING_TEXT_CHARS),
  };
};

/** Appends entries to the record under its document lock, keeping the newest `MAX_CHILD_WARNINGS`. */
export const appendChildWarnings = Effect.fn("ChildWarningLog.append")(function* (
  file: string,
  entries: ReadonlyArray<ChildWarningEntry>,
) {
  const documents = yield* JsonDocumentStore;
  yield* documents.modifyObject(file, (document) =>
    Effect.sync(() => {
      const kept = Arr.takeRight([...storedEntries(document), ...entries], MAX_CHILD_WARNINGS);
      const warnings: Array<JsonObject> = Arr.map(kept, (entry) => encodeEntry(entry));
      return { value: undefined, document: { warnings } };
    }),
  );
});

export type ChildWarningRecord =
  | { readonly kind: "readable"; readonly entries: ReadonlyArray<ChildWarningEntry> }
  | { readonly kind: "unreadable" };

/** The stored warnings, oldest first, for the maintainer's summary. A missing file has none. */
export const readChildWarnings = (
  agentDirectory: string,
): Effect.Effect<ChildWarningRecord, never, JsonDocumentStore> =>
  JsonDocumentStore.use((documents) =>
    documents.readObject(childWarningLogPath(agentDirectory)),
  ).pipe(
    Effect.map(
      (document): ChildWarningRecord => ({
        kind: "readable",
        entries: document === undefined ? [] : storedEntries(document),
      }),
    ),
    Effect.orElseSucceed((): ChildWarningRecord => ({ kind: "unreadable" })),
  );

export interface ChildWarningLogContract {
  /**
   * Queues a warning for the record and returns at once. Saving happens in the background and
   * never fails the caller: a failed save, or a warning dropped because too many are waiting,
   * only logs a diagnostic.
   */
  readonly record: (report: ChildWarningReport) => Effect.Effect<void>;
}

export interface ChildWarningLogOptions {
  readonly agentDirectory: string;
  readonly sessionKey?: string | undefined;
}

const makeChildWarningLog = Effect.fn("ChildWarningLog.make")(function* (
  options: ChildWarningLogOptions,
) {
  const documents = yield* JsonDocumentStore;
  const file = childWarningLogPath(options.agentDirectory);
  const ingress = yield* makeSynchronousIngress({
    capacity: PENDING_WARNINGS,
    overflow: "drop",
    handle: (report: ChildWarningReport) =>
      appendChildWarnings(file, [childWarningEntry(report, options.sessionKey)]).pipe(
        Effect.provideService(JsonDocumentStore, documents),
        Effect.catch((error) =>
          Effect.logWarning(`A subagent warning wasn't saved to its record: ${error.message}`),
        ),
      ),
  }).pipe(Effect.orDie);
  return {
    record: (report) =>
      Effect.suspend(() =>
        ingress.offer(report) === "dropped"
          ? Effect.logWarning("A subagent warning wasn't saved: too many were waiting.")
          : Effect.void,
      ),
  } satisfies ChildWarningLogContract;
});

/**
 * The root's durable record of the warnings its subagents report, kept as evidence of harness and
 * environment problems. It lives with the root runtime; nothing in it leaves the machine.
 */
export class ChildWarningLog extends Context.Service<ChildWarningLog, ChildWarningLogContract>()(
  "pi-subagents/boundary/child-warning-log/ChildWarningLog",
) {
  static readonly layer = (
    options: ChildWarningLogOptions,
  ): Layer.Layer<ChildWarningLog, never, JsonDocumentStore> =>
    Layer.effect(this, makeChildWarningLog(options));
}
