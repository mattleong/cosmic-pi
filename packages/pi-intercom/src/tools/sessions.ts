import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { safeTextPrefix } from "pi-cosmic-core/text";
import { synchronousRandomHex } from "pi-cosmic-core/platform/native-crypto";
import type { SessionRecord } from "../registry/schema.ts";
import { IntercomRegistry, LIVENESS_CONCURRENCY, ownerIsDead } from "../registry/store.ts";
import { IntercomSession } from "../session/service.ts";
import { sessionAnswered, deliverMessage, describeSessions, readLastMessage, type IntercomClientError } from "../transport/client.ts";
import { MAX_CWD_CHARS, MAX_IDENTITY_CHARS, MAX_MESSAGE_CHARS, type IntercomRefused } from "../transport/protocol.ts";
import * as Contract from "./contract.ts";

const MESSAGE_ID_BYTES = 16;

/** A send or read that didn't happen; the code says why. */
export class SessionToolRefusal extends Schema.TaggedError<SessionToolRefusal, { readonly brand: unique symbol }>()("SessionToolRefusal", {
  code: Contract.ToolRefusalCodeSchema,
  session: Schema.optionalKey(Contract.SessionViewSchema),
}) {}

const isRefusal = Schema.is(SessionToolRefusal);

const viewOf = (record: Pick<SessionRecord, "sessionId" | "name" | "cwd">): Contract.SessionView => ({
  sessionId: safeTextPrefix(record.sessionId, MAX_IDENTITY_CHARS),
  ...(record.name !== undefined && { name: safeTextPrefix(record.name, MAX_IDENTITY_CHARS) }),
  cwd: safeTextPrefix(record.cwd, MAX_CWD_CHARS),
});

/** Records of other runtimes; ones whose owners are dead are left for the next sweep. */
const peerRecords = Effect.gen(function* () {
  const registry = yield* IntercomRegistry;
  const self = yield* IntercomSession.use((session) => session.record);
  const { records } = yield* registry.list();
  return Arr.filter(records, (record) => record.instance !== self.instance);
});

/** Describes each record, dropping one that didn't answer when its owner is dead. */
const describeLive = Effect.fn("IntercomTools.describeLive")(function* (records: ReadonlyArray<SessionRecord>) {
  const described = yield* describeSessions(records);
  return yield* Effect.filter(
    described,
    ({ target, result }) => (sessionAnswered(result) ? Effect.succeed(true) : Effect.map(ownerIsDead(target), (dead) => !dead)),
    { concurrency: LIVENESS_CONCURRENCY },
  );
});

const clientRefusalCode = (error: IntercomClientError): Contract.ToolRefusalCode =>
  error.reason === "timeout" || error.reason === "unresponsive" ? "session_unresponsive" : "session_unreachable";

type Described = Effect.Success<ReturnType<typeof describeLive>>[number];

/** How much a failed `Describe` shows about its session: a refusal proves the token, and taking the connection proves more than nothing answering. */
const evidenceRank = ({ result }: Described): number => {
  if (Result.isSuccess(result) || Predicate.isTagged(result.failure, "IntercomRefused")) return 0;
  return clientRefusalCode(result.failure) === "session_unresponsive" ? 1 : 2;
};

/** Most informative first, then by instance, so the outcome doesn't depend on listing order. */
const byEvidence: Order.Order<Described> = (left, right) =>
  Order.Number(evidenceRank(left), evidenceRank(right)) || Fn.pipe(left.target.instance, Str.localeCompare(right.target.instance));

/** The caller couldn't reach the recipient, or the recipient refused before handling anything. */
const refusedBy = (record: SessionRecord) => (error: IntercomClientError | IntercomRefused) =>
  SessionToolRefusal.make({ code: Predicate.isTagged(error, "IntercomRefused") ? error.code : clientRefusalCode(error), session: viewOf(record) });

/**
 * A lone match is checked by the call itself. Among duplicates, the one session that answered `Describe` is addressed: answering proves it holds its record's
 * token, while a silent record, such as a suspended Pi's, can't take the call anyway. Several answering sessions are ambiguous; with none, the most informative
 * failure among owners not known to be dead names why it can't be reached, whatever order the registry listed them in.
 */
const resolvePeer = Effect.fn("IntercomTools.resolvePeer")(function* (to: string) {
  const matches = Arr.filter(yield* peerRecords, (record) => record.sessionId === to);
  const [only] = matches;
  if (!only) return yield* SessionToolRefusal.make({ code: "session_not_found" });
  if (matches.length === 1) return only;
  const live = yield* describeLive(matches);
  const answering = Arr.filter(live, ({ result }) => Result.isSuccess(result));
  const [first] = answering;
  if (first !== undefined && answering.length > 1) return yield* SessionToolRefusal.make({ code: "session_ambiguous", session: viewOf(first.target) });
  if (first !== undefined) return first.target;
  const [silent] = Arr.sort(live, byEvidence);
  if (silent === undefined) return yield* SessionToolRefusal.make({ code: "session_not_found" });
  if (Result.isFailure(silent.result)) return yield* refusedBy(silent.target)(silent.result.failure);
  return silent.target;
});

/** A recipient that never answered isn't a session anymore when its owner is dead. */
const unanswered = Effect.fn("IntercomTools.unanswered")(function* (record: SessionRecord, error: IntercomClientError | IntercomRefused) {
  if (Predicate.isTagged(error, "IntercomClientError") && (yield* ownerIsDead(record))) return yield* SessionToolRefusal.make({ code: "session_not_found" });
  return yield* refusedBy(record)(error);
});

/** A refusal comes from the session itself, which proved it holds its token. */
const silentState = (error: IntercomClientError | IntercomRefused): Contract.ListedSession["state"] => {
  if (Predicate.isTagged(error, "IntercomRefused")) return "unavailable";
  return clientRefusalCode(error) === "session_unresponsive" ? "unresponsive" : "unreachable";
};

const byName = (left: Contract.ListedSession, right: Contract.ListedSession): number =>
  Fn.pipe(left.name ?? "", Str.localeCompare(right.name ?? "")) || Fn.pipe(left.sessionId, Str.localeCompare(right.sessionId));

/**
 * Every other live session, described live; one that refuses is unavailable, one that doesn't answer in time is unresponsive, and one nothing answers for is
 * unreachable. Only sessions that answered count as duplicates, since only they can be addressed.
 */
export const listSessions = Effect.fn("IntercomTools.list")(function* () {
  const described = yield* describeLive(yield* peerRecords);
  const counts = new Map<string, number>();
  for (const { target, result } of described) if (Result.isSuccess(result)) counts.set(target.sessionId, (counts.get(target.sessionId) ?? 0) + 1);
  const sessions = Arr.map(described, ({ target, result }): Contract.ListedSession => {
    if (Result.isFailure(result)) return { ...viewOf(target), state: silentState(result.failure), duplicate: false };
    const { sessionId } = target;
    return { ...viewOf({ ...result.success, sessionId }), state: result.success.state, duplicate: (counts.get(sessionId) ?? 0) > 1 };
  });
  sessions.sort(byName);
  return {
    ...Contract.contractEnvelope,
    tool: Contract.SESSION_TOOL.list,
    sessions: sessions.slice(0, Contract.MAX_LISTED_SESSIONS),
    omitted: Math.max(0, sessions.length - Contract.MAX_LISTED_SESSIONS),
  } satisfies Contract.SessionListContract;
});

/** How long a send or read waits before trying a session that seemed gone once more. */
export const RELOAD_RETRY_DELAY = "250 millis";

/**
 * A session reloading under its id refuses while it closes, then is briefly unregistered or not yet listening, which looks like one that exited. Each of these
 * refusals proves nothing was handled, so the call resolves the id again and retries once; the wait ends with the caller's interruption. A session that keeps
 * refusing, or is gone for good, is reported after the retry.
 */
const RETRIED: ReadonlySet<Contract.ToolRefusalCode> = new Set(["session_not_found", "session_unreachable", "session_unavailable"]);

/** Told which session an id names as soon as it resolves, before the call settles. */
export type OnResolved = (session: Contract.SessionView) => void;

const withRecipient = <A>(
  to: string,
  onResolved: OnResolved | undefined,
  send: (record: SessionRecord, session: Contract.SessionView) => Effect.Effect<A, IntercomClientError | IntercomRefused>,
) => {
  const attempt = Effect.gen(function* () {
    const record = yield* resolvePeer(to);
    if (onResolved) yield* Effect.sync(() => onResolved(viewOf(record)));
    return yield* send(record, viewOf(record)).pipe(Effect.catch((error) => unanswered(record, error)));
  });
  return attempt.pipe(
    Effect.catchIf(
      (error) => isRefusal(error) && RETRIED.has(error.code),
      () => Effect.andThen(Effect.sleep(RELOAD_RETRY_DELAY), attempt),
    ),
  );
};

/**
 * A timeout or connection lost after the request went out leaves the outcome uncertain: the recipient may have taken it. Only definite failures reach the retry
 * path.
 */
export const sendToSession = Effect.fn("IntercomTools.send")(function* (to: string, text: string, onResolved?: OnResolved) {
  if (text.length > MAX_MESSAGE_CHARS) return yield* SessionToolRefusal.make({ code: "session_message_too_long" });
  const self = yield* IntercomSession.use((session) => session.record);
  const messageId = yield* Effect.sync(() => synchronousRandomHex(MESSAGE_ID_BYTES));
  const message = { from: viewOf(self), messageId, text };
  return yield* withRecipient(to, onResolved, (record, session) =>
    Effect.gen(function* () {
      const base = { ...Contract.contractEnvelope, tool: Contract.SESSION_TOOL.send, session } as const;
      const delivered = yield* Effect.result(deliverMessage(record, message));
      if (Result.isSuccess(delivered)) return { ...base, outcome: "delivered", disposition: delivered.success } satisfies Contract.SessionSendDetails;
      const failure = delivered.failure;
      if (Predicate.isTagged(failure, "IntercomClientError")) {
        const { reason } = failure;
        if (reason === "timeout" || reason === "disconnected" || reason === "protocol")
          return { ...base, outcome: "uncertain", reason } satisfies Contract.SessionSendDetails;
      }
      return yield* failure;
    }),
  );
});

/** The latest assistant text of the session with id `to`; reading never changes the session. */
export const readSession = (to: string, onResolved?: OnResolved) =>
  withRecipient(to, onResolved, (record, session) =>
    Effect.map(
      readLastMessage(record),
      (last) => ({ ...Contract.contractEnvelope, tool: Contract.SESSION_TOOL.read, session, ...last }) satisfies Contract.SessionReadContract,
    ),
  );
