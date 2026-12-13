import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { AgentDirectory } from "pi-cosmic-core/platform/agent-directory";
import { probeProcessLiveness, type ProcessIdentity, type ProcessLiveness } from "pi-cosmic-core/platform/process-start";
import { synchronousRandomHex } from "pi-cosmic-core/platform/native-crypto";
import { utf8ByteLength } from "pi-cosmic-core/text";
import { DESCRIBE_CONCURRENCY, describeSession, sessionAnswered } from "../transport/client.ts";
import * as Files from "./private-files.ts";
import { RecordOwnerFromJson, SessionRecordFromJson, SocketOwnerFromJson, socketOwner, type SessionRecord } from "./schema.ts";

const INTERCOM_DIRECTORY = "intercom";
const SESSIONS_DIRECTORY = "sessions";
const SOCKETS_DIRECTORY = "s";
/** Leaves room under the 104-byte macOS and 108-byte Linux `sun_path` limits. */
export const MAX_SOCKET_PATH_BYTES = 100;
/** Names this user's private namespace for fallback socket directories: `pi-intercom-<uid>`. */
export const FALLBACK_NAMESPACE_PREFIX = "pi-intercom-";
const FALLBACK_SOCKET_NAME = "intercom.sock";
const SOCKET_OWNER_FILE = "owner.json";
const TOMBSTONE_SUFFIX = ".tombstone";
const MAX_RECORD_BYTES = 16 * 1024;
const MAX_OWNER_BYTES = 1024;
/** Record files one listing reads; any beyond are left unread. */
const MAX_LISTED_RECORDS = 1024;
/** Fallback socket directories and record tombstones one sweep examines. */
const MAX_SWEPT_ENTRIES = 256;
/** A sweep stops examining owners after this long; the next sweep continues. */
const MAX_SWEEP_MILLIS = 2_000;
/** A fallback socket directory without an owner record, or a record that doesn't decode, is reclaimed once unchanged this long. */
const ABANDONED_RETENTION_MILLIS = 24 * 60 * 60 * 1000;
const LIST_CONCURRENCY = 16;
/** Owner liveness checks one operation runs at once; each can spawn `ps`. */
export const LIVENESS_CONCURRENCY = 8;
const RECORD_FILE = /^([0-9a-f]{32})\.json$/;
const RECORD_TOMBSTONE = /^\.([0-9a-f]{32})\.json\.[0-9a-f]{16}\.tombstone$/;
const SOCKET_DIRECTORY = /^([0-9a-f]{32})(\.[0-9a-f]{16}\.tombstone)?$/;
/** The entries a fallback socket directory may hold: its socket, owner record, and their writes. */
const SOCKET_DIRECTORY_ENTRY = /^(intercom\.sock|owner\.json|\.owner\.json\.[0-9a-f]{16}\.tmp)$/;

export class IntercomRegistryError extends Schema.TaggedError<IntercomRegistryError, { readonly brand: unique symbol }>()("IntercomRegistryError", {
  operation: Schema.Literals(["prepare", "write", "remove", "list", "reserve"]),
}) {}

type RegistryOperation = IntercomRegistryError["operation"];

const failAs = (operation: RegistryOperation) => Effect.mapError(() => IntercomRegistryError.make({ operation }));

/**
 * `unsafe`: a link, another user's file, a file others may read, or an oversized one; `unreadable`: the OS refused the read; `invalid`: the contents don't
 * decode or name another instance than the file.
 */
export type SkippedRecordReason = "unsafe" | "unreadable" | "invalid";

export type SkippedRecord = Readonly<{ file: string; reason: SkippedRecordReason }>;

export interface IntercomRegistryOptions {
  /** Where this user's fallback socket namespace goes when socket paths would be too long. */
  readonly fallbackRoot: string;
}

/** Whether a record's owner process still runs. Asking it can spawn `ps`, so it is consulted only for owners whose session didn't answer. */
export const OwnerLiveness = Context.Reference<(owner: ProcessIdentity) => Effect.Effect<ProcessLiveness>>("pi-intercom/OwnerLiveness", {
  defaultValue: () => probeProcessLiveness,
});

/** Dead only on positive evidence; an owner whose liveness is unknown is kept. */
export const ownerIsDead = Effect.fn("IntercomRegistry.ownerIsDead")(function* (owner: ProcessIdentity) {
  const liveness = yield* OwnerLiveness;
  return (yield* liveness({ pid: owner.pid, started: owner.started })) === "dead";
});

const decodeRecord = Schema.decodeOption(SessionRecordFromJson);
const decodeRecordOwner = Schema.decodeOption(RecordOwnerFromJson);
const decodeOwner = Schema.decodeOption(SocketOwnerFromJson);

/** Runs a probe for what is left of the sweep's time budget; one it cuts off proves nothing. */
const withinBudget = <A, E, R>(until: number, probe: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => (now >= until ? Effect.succeed(Option.none<A>()) : Effect.timeoutOption(probe, until - now)));

const temporarySuffix = Effect.sync(() => synchronousRandomHex(8));
const evidence = (path: string) => Effect.all([Files.ownFile(path), Files.readPrivateFile(path, MAX_RECORD_BYTES)]);
const entriesOf = (directory: string) => Files.listEntries(directory).pipe(Effect.orElseSucceed(() => []));

const sameRecord = (left: SessionRecord, right: SessionRecord): boolean =>
  left.instance === right.instance && left.pid === right.pid && left.started === right.started && left.socket === right.socket && left.token === right.token;

/**
 * Owns the intercom registry under `<agentDir>/intercom`: private directories, atomic record replacement, listing, socket path reservation, and the sweep of
 * records whose owner has died. Each record has exactly one writer, the session runtime that generated its instance.
 */
export class IntercomRegistry extends Context.Service<IntercomRegistry>()("pi-intercom/registry/store/IntercomRegistry", {
  make: Effect.fn("IntercomRegistry.make")(function* (options: IntercomRegistryOptions) {
    const paths = yield* Path.Path;
    const agentDirectory = yield* AgentDirectory;
    const root = paths.join(agentDirectory, INTERCOM_DIRECTORY);
    const sessions = paths.join(root, SESSIONS_DIRECTORY);
    const sockets = paths.join(root, SOCKETS_DIRECTORY);
    const recordPath = (instance: string) => paths.join(sessions, `${instance}.json`);
    const preferredSocketPath = (instance: string) => paths.join(sockets, `${instance}.sock`);
    const fallbackNamespace = Effect.sync(() => {
      const uid = Files.currentUserId();
      return uid === undefined ? undefined : paths.join(options.fallbackRoot, `${FALLBACK_NAMESPACE_PREFIX}${uid}`);
    });

    /** Makes `<agentDir>/intercom` and one directory in it private, refusing links. */
    const managedDirectory = Effect.fnUntraced(function* (directory: string) {
      yield* Files.ensureDirectoryPath(agentDirectory);
      yield* Files.ensurePrivateDirectory(root);
      yield* Files.ensurePrivateDirectory(directory);
    }, failAs("prepare"));

    const temporaryFor = (target: string) =>
      Effect.map(temporarySuffix, (suffix) => paths.join(paths.dirname(target), `.${paths.basename(target)}.${suffix}.tmp`));

    const write = Effect.fn("IntercomRegistry.write")(function* (record: SessionRecord) {
      const source = yield* Schema.encodeEffect(SessionRecordFromJson)(record).pipe(failAs("write"));
      yield* managedDirectory(sessions);
      const target = recordPath(record.instance);
      yield* Files.writePrivateFile(target, yield* temporaryFor(target), source).pipe(failAs("write"));
    });

    const remove = Effect.fn("IntercomRegistry.remove")(function* (instance: string) {
      yield* Files.removeOwnEntry(recordPath(instance)).pipe(failAs("remove"));
    });

    const readRecordAt = (path: string) => Files.readPrivateFile(path, MAX_RECORD_BYTES).pipe(Effect.map(decodeRecord));

    // Files removed between listing and reading have no entry in either result.
    const readRecord = (file: string): Effect.Effect<SessionRecord | SkippedRecord | undefined> =>
      readRecordAt(paths.join(sessions, file)).pipe(
        Effect.match({
          onFailure: ({ reason }): SkippedRecord | undefined =>
            reason === "missing" ? undefined : { file, reason: reason === "failed" ? "unreadable" : "unsafe" },
          onSuccess: (record): SessionRecord | SkippedRecord =>
            Option.isSome(record) && `${record.value.instance}.json` === file ? record.value : { file, reason: "invalid" },
        }),
      );

    const list = Effect.fn("IntercomRegistry.list")(function* () {
      yield* managedDirectory(sessions);
      const files = yield* Files.listEntries(sessions).pipe(failAs("list"));
      const candidates = Arr.filter(files, (file) => RECORD_FILE.test(file)).slice(0, MAX_LISTED_RECORDS);
      const reads = yield* Effect.forEach(candidates, readRecord, { concurrency: LIST_CONCURRENCY });
      const [records, skipped] = Arr.partition(
        Arr.filter(reads, (read) => read !== undefined),
        (read) => ("file" in read ? Result.fail(read) : Result.succeed(read)),
      );
      if (skipped.length > 0) yield* Effect.logWarning("Skipped unreadable intercom session records.").pipe(Effect.annotateLogs({ skipped: skipped.length }));
      return { records, skipped };
    });

    // A failed socket removal must leave the tombstone as evidence for the next sweep.
    const removeClaim = (path: string, record?: SessionRecord) => {
      const socket = record && record.socket === preferredSocketPath(record.instance) ? Files.removeOwnEntry(record.socket) : Effect.void;
      return socket.pipe(
        Effect.andThen(Files.removeOwnEntry(path)),
        Effect.catch(() => Effect.logWarning("Couldn't clear an intercom tombstone.")),
      );
    };

    /**
     * Moves a record file aside, so exactly one concurrent sweeper retires it and listings never see a half-removed record, and then checks that the claimed
     * file is the one judged before removing it. A file its owner rewrote in between goes back. The claim, check, and restore run uninterruptibly, so an
     * interrupted sweep never leaves a claimed record parked as a tombstone.
     */
    const claimRecordFile = Effect.fnUntraced(
      function* (instance: string, judged: (file: string) => Effect.Effect<boolean>, record?: SessionRecord) {
        const path = recordPath(instance);
        const tombstone = paths.join(sessions, `.${instance}.json.${yield* temporarySuffix}${TOMBSTONE_SUFFIX}`);
        if (!(yield* Effect.isSuccess(Files.renameEntry(path, tombstone)))) return false;
        if (!(yield* judged(tombstone))) {
          // Restores it unless its owner has already written a new one.
          yield* Files.linkEntry(tombstone, path).pipe(
            Effect.andThen(removeClaim(tombstone)),
            Effect.catch(({ reason }) => (reason === "exists" ? Effect.void : Effect.logWarning("Couldn't restore an intercom record."))),
          );
          return false;
        }
        yield* removeClaim(tombstone, record);
        return true;
      },
      (effect) => Effect.uninterruptible(effect),
    );

    /** Retires a dead owner's record, unless its owner rewrote it since it was judged dead. */
    const retireRecord = (record: SessionRecord) =>
      claimRecordFile(
        record.instance,
        (tombstone) =>
          readRecordAt(tombstone).pipe(
            Effect.map(Option.exists((read) => sameRecord(read, record))),
            Effect.orElseSucceed(() => false),
          ),
        record,
      );

    /** Removes only the entries a socket directory may hold, then the emptied directory. */
    const clearSocketDirectory = Effect.fnUntraced(function* (directory: string) {
      const entries = yield* Files.listEntries(directory);
      if (!entries.every((entry) => SOCKET_DIRECTORY_ENTRY.test(entry))) return false;
      // The owner record goes last: until then the directory still proves whose it was.
      for (const entry of entries) if (entry !== SOCKET_OWNER_FILE) yield* Files.removeOwnEntry(paths.join(directory, entry));
      if (Arr.contains(entries, SOCKET_OWNER_FILE)) yield* Files.removeOwnEntry(paths.join(directory, SOCKET_OWNER_FILE));
      yield* Files.removeEmptyDirectory(directory);
      return true;
    });

    /**
     * A sweep owns its deadline and the set of answering runtimes. Only a silent session's owner is probed; even a refusal proves liveness. Unknown or
     * timed-out probes keep the entry. Claims finish outside the deadline to avoid stranding a moved entry.
     */
    const sweep = Effect.fn("IntercomRegistry.sweep")(function* () {
      const until = (yield* Clock.currentTimeMillis) + MAX_SWEEP_MILLIS;
      const answered = new Set<string>();
      const liveness = yield* Semaphore.make(LIVENESS_CONCURRENCY);
      const ownerDead = (owner: ProcessIdentity) =>
        Effect.map(
          withinBudget(until, ownerIsDead(owner)),
          Option.getOrElse(() => false),
        );
      const { records, skipped } = yield* list();
      const retired = yield* Effect.filter(
        records,
        (record) =>
          Effect.gen(function* () {
            const described = yield* withinBudget(until, Effect.result(describeSession(record)));
            if (Option.isNone(described)) return false;
            if (sessionAnswered(described.value)) {
              answered.add(record.instance);
              return false;
            }
            return (yield* liveness.withPermit(ownerDead(record))) && (yield* retireRecord(record));
          }),
        { concurrency: DESCRIBE_CONCURRENCY },
      );

      const visit = Effect.fnUntraced(function* (entries: readonly string[], retire: (entry: string) => Effect.Effect<boolean>) {
        let removed = 0;
        for (const entry of entries.slice(0, MAX_SWEPT_ENTRIES)) {
          if ((yield* Clock.currentTimeMillis) >= until) break;
          if (yield* retire(entry)) removed++;
        }
        return removed;
      });

      /**
       * An invalid record naming an owner needs positive evidence of death; one naming none needs a day without changes. Re-read even a tombstone: unsafe,
       * unreadable or replaced files prove nothing. A live owner may rewrite only at start and when renamed.
       */
      const sweepFile = (pattern: RegExp, claimed: boolean) =>
        Effect.fnUntraced(function* (file: string): Effect.fn.Return<boolean> {
          const instance = pattern.exec(file)?.[1];
          if (!instance) return false;
          const path = paths.join(sessions, file);
          const judged = yield* Effect.option(evidence(path));
          if (Option.isNone(judged)) return false;
          const [identity, source] = judged.value;
          const decoded = decodeRecord(source);
          const record = Option.isSome(decoded) && decoded.value.instance === instance ? decoded.value : undefined;
          if (record && (!claimed || answered.has(instance))) return false;
          const owner = decodeRecordOwner(source);
          const abandoned = Option.isSome(owner)
            ? yield* ownerDead(owner.value)
            : (yield* Clock.currentTimeMillis) - identity.modifiedMillis > ABANDONED_RETENTION_MILLIS;
          if (!abandoned) return false;
          const unchanged = (tombstone: string) =>
            evidence(tombstone).pipe(
              Effect.map(([moved, text]) => Files.sameEntry(identity, moved) && identity.modifiedMillis === moved.modifiedMillis && text === source),
              Effect.orElseSucceed(() => false),
            );
          if (!claimed) return yield* claimRecordFile(instance, unchanged);
          if (!(yield* unchanged(path))) return false;
          yield* removeClaim(path, record);
          return true;
        });
      const invalid = Arr.flatMap(skipped, ({ file, reason }) => (reason === "invalid" ? [file] : []));
      const abandoned = yield* visit(invalid, sweepFile(RECORD_FILE, false));
      const files = yield* entriesOf(sessions);
      yield* visit(
        Arr.filter(files, (name) => RECORD_TOMBSTONE.test(name)),
        sweepFile(RECORD_TOMBSTONE, true),
      );

      // Only this user's own namespace is swept; a link or another user's directory isn't.
      const namespace = yield* fallbackNamespace;
      const total = retired.length + abandoned;
      if (namespace === undefined || !(yield* Effect.isSuccess(Files.ownDirectory(namespace)))) return { records: total, socketDirectories: 0 };

      /** A missing owner needs a day of inactivity. An unreadable or malformed one proves nothing. */
      const socketEvidence = Effect.fnUntraced(function* (directory: string) {
        const identity = yield* Effect.option(Files.ownDirectory(directory));
        if (Option.isNone(identity)) return undefined;
        const source = yield* Effect.result(Files.readPrivateFile(paths.join(directory, SOCKET_OWNER_FILE), MAX_OWNER_BYTES));
        if (Result.isSuccess(source)) return { identity: identity.value, source: source.success };
        if (source.failure.reason !== "missing" || (yield* Clock.currentTimeMillis) - identity.value.modifiedMillis <= ABANDONED_RETENTION_MILLIS)
          return undefined;
        return { identity: identity.value, source: undefined };
      });

      const removeSocket = Effect.fnUntraced(function* (entry: string) {
        const match = SOCKET_DIRECTORY.exec(entry);
        const instance = match?.[1];
        if (!instance || answered.has(instance)) return false;
        const directory = paths.join(namespace, entry);
        const judged = yield* socketEvidence(directory);
        if (!judged) return false;
        if (judged.source !== undefined) {
          const owner = decodeOwner(judged.source);
          if (Option.isNone(owner) || owner.value.instance !== instance || !(yield* ownerDead(owner.value))) return false;
        }

        // Don't move a directory whose owner changed during the probe. Recheck the
        // claimed entry too; a later sweep can resume any interrupted tombstone cleanup.
        const unchanged = Effect.fnUntraced(function* (path: string) {
          const latest = yield* socketEvidence(path);
          return latest !== undefined && Files.sameEntry(latest.identity, judged.identity) && latest.source === judged.source;
        });
        if (!(yield* unchanged(directory))) return false;
        let tombstone = directory;
        if (!match?.[2]) {
          tombstone = `${directory}.${yield* temporarySuffix}${TOMBSTONE_SUFFIX}`;
          if (!(yield* Effect.isSuccess(Files.renameEntry(directory, tombstone))) || !(yield* unchanged(tombstone))) return false;
        }
        return yield* clearSocketDirectory(tombstone).pipe(Effect.orElseSucceed(() => false));
      });
      return { records: total, socketDirectories: yield* visit(yield* entriesOf(namespace), removeSocket) };
    });

    /**
     * Chooses this runtime's socket path. The shared socket directory is used when the path fits `sun_path`; otherwise a new directory named for the instance,
     * in this user's private fallback namespace, holds the socket beside an owner record, and this scope removes that directory.
     */
    const reserveSocket = Effect.fn("IntercomRegistry.reserveSocket")(function* (instance: string, owner: ProcessIdentity) {
      const preferred = preferredSocketPath(instance);
      if (utf8ByteLength(preferred) <= MAX_SOCKET_PATH_BYTES) {
        yield* managedDirectory(sockets);
        return preferred;
      }
      const namespace = yield* fallbackNamespace;
      if (namespace === undefined) return yield* IntercomRegistryError.make({ operation: "reserve" });
      const directory = paths.join(namespace, instance);
      const socket = paths.join(directory, FALLBACK_SOCKET_NAME);
      if (utf8ByteLength(socket) > MAX_SOCKET_PATH_BYTES) return yield* IntercomRegistryError.make({ operation: "reserve" });
      yield* Files.ensurePrivateDirectory(namespace).pipe(failAs("reserve"));
      yield* Effect.acquireRelease(Files.createPrivateDirectory(directory).pipe(failAs("reserve")), () =>
        clearSocketDirectory(directory).pipe(
          Effect.flatMap((cleared) => (cleared ? Effect.void : Effect.logWarning("Kept an intercom socket directory."))),
          Effect.catch(() => Effect.logWarning("Couldn't remove the intercom socket directory.")),
        ),
      );
      const source = yield* Schema.encodeEffect(SocketOwnerFromJson)(socketOwner(instance, owner.pid, owner.started)).pipe(failAs("reserve"));
      const ownerPath = paths.join(directory, SOCKET_OWNER_FILE);
      yield* Files.writePrivateFile(ownerPath, yield* temporaryFor(ownerPath), source).pipe(failAs("reserve"));
      return socket;
    });

    return { write, remove, list, sweep, reserveSocket };
  }),
}) {
  static readonly layer = (options: IntercomRegistryOptions): Layer.Layer<IntercomRegistry, never, Path.Path | AgentDirectory> =>
    Layer.effect(this, this.make(options));
}
