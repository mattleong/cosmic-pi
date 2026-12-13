import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equivalence from "effect/Equivalence";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import * as Struct from "effect/Struct";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { freezeSnapshot, frozenProjection } from "pi-cosmic-core/projection";
import { invokeBestEffort } from "pi-cosmic-core/host-session";
import { sanitizeTerminalLine, sanitizeDiagnosticContent } from "pi-cosmic-core/security";
import { ActivitySnapshotSchema, ActivityStartingSchema, activityKey, type ActivityDetail, type ActivityEnvelope, type ActivityItem } from "./protocol.ts";
import { decodeActivityDetail, plainActivityDetail } from "./detail.ts";
import { retainActivity, type ActivityAction, type ActivityRow } from "./model.ts";
import { detachActivityItem } from "./detach.ts";
import { ACTIVITY_LIMITS } from "./limits.ts";
import { SPINNER_FRAME_MS } from "../manager/chrome.ts";

export class ActivityError extends Schema.TaggedError<ActivityError, { readonly brand: unique symbol }>()("ActivityError", {
  reason: Schema.Literals(["invalid", "stale", "failed"]),
}) {}
interface Provider {
  readonly token: object;
  readonly generation: number;
  readonly invoke: NonNullable<ActivityEnvelope["invoke"]>;
  readonly getDetail?: ActivityEnvelope["getDetail"];
  readonly acknowledge: NonNullable<ActivityEnvelope["acknowledge"]>;
  readonly items: readonly ActivityRow[];
  /** The decoded items `items` were cleaned from, in the same order. */
  readonly sources: readonly ActivityItem[];
  readonly starting: number;
}
interface State {
  readonly closed: boolean;
  readonly serial: number;
  readonly providers: ReadonlyMap<string, Provider>;
  readonly retired: ReadonlySet<object>;
  readonly rows: readonly ActivityRow[];
}
export interface ActivityDetailRequest {
  readonly key: string;
  readonly generation: number;
  readonly revision: string;
}
export interface ActivityActionRequest extends ActivityDetailRequest {
  readonly actionId: string;
}
export interface ActivityServiceContract {
  readonly receive: (event: ActivityEnvelope) => Effect.Effect<void, ActivityError>;
  readonly invoke: (request: ActivityActionRequest) => Effect.Effect<void, ActivityError>;
  readonly detail: (request: ActivityDetailRequest) => Effect.Effect<ActivityDetail, ActivityError>;
}
type ActivityViewSnapshot = Readonly<{ rows: readonly ActivityRow[]; starting: number; closed: boolean }>;
export interface ActivityServiceOptions {
  readonly publish: (rows: readonly ActivityRow[], starting: number) => void;
  readonly changed?: () => void;
  readonly tick?: (now: number) => void;
  readonly connect?: (service: ActivityServiceContract) => () => void;
}
const invalid = () => ActivityError.make({ reason: "invalid" });
const stale = () => ActivityError.make({ reason: "stale" });
const failed = () => ActivityError.make({ reason: "failed" });
const isActivityError = Schema.is(ActivityError);
const asActivityError = (cause: unknown) => (isActivityError(cause) ? cause : failed());
// Foreign callbacks may throw or return a rejected thenable; both are contained.
const bestEffort = (run: () => void) => Effect.sync(() => invokeBestEffort(run));
const cleanDetail = (text: string) =>
  sanitizeDiagnosticContent(Arr.join(Arr.map(Str.split(Fn.pipe(text, Str.slice(0, ACTIVITY_LIMITS.detail)), "\n"), sanitizeTerminalLine), "\n"), {
    maximumLength: ACTIVITY_LIMITS.detail,
  });
type Acknowledgement = readonly [Provider, boolean];
const uniqueIds = (ids: readonly string[]) => new Set(ids).size === ids.length;
const consistentSnapshot = (items: readonly ActivityItem[]) =>
  uniqueIds(Arr.map(items, (item) => item.id)) && Arr.every(items, (item) => uniqueIds(Arr.map(item.actions ?? [], (action) => action.id)));
type ProviderIdentity = Omit<Provider, "items" | "sources" | "starting">;
const withoutProviderRows = (rows: readonly ActivityRow[], providerId: string) => Arr.filter(rows, (row) => row.providerId !== providerId);
const decodeSnapshotItems = decodeUnknownOrUndefined(ActivitySnapshotSchema);
const decodeStarting = decodeUnknownOrUndefined(ActivityStartingSchema);
// The schema owns the fields. Compare their values, not property presence: a producer may
// send an explicit undefined on one publication and omit the same optional field on the next.
const itemFields = ActivitySnapshotSchema.value.members[0].fields;
const scalars = Struct.keys(Struct.omit(itemFields, ["parent", "actions"]));
const actionFields = Struct.keys(itemFields.actions.schema.members[0].value.fields);
const sameActions = Equivalence.Array<ActivityAction>((left, right) => Arr.every(actionFields, (field) => left[field] === right[field]));
const sameItem = (left: ActivityItem, right: ActivityItem) =>
  Arr.every(scalars, (key) => left[key] === right[key]) &&
  left.parent?.providerId === right.parent?.providerId &&
  left.parent?.itemId === right.parent?.itemId &&
  (left.actions === right.actions || (left.actions !== undefined && right.actions !== undefined && sameActions(left.actions, right.actions)));
// Item revisions are producer claims; content decides whether a republish changes anything.
const sameItems = Equivalence.Array(sameItem);
/**
 * Cleans each item into a frozen row. An item equal to the one its provider last published keeps that row, so it is not sanitized again and publications can
 * share it by reference.
 */
const cleanedRows = (providerId: string, generation: number, items: readonly ActivityItem[], previous: Provider | undefined): readonly ActivityRow[] => {
  const cleaned = new Map(Arr.map(Arr.zip(previous?.sources ?? [], previous?.items ?? []), ([source, row]) => [source.id, { source, row }] as const));
  return Arr.map(items, (item) => {
    const prior = cleaned.get(item.id);
    if (prior && sameItem(item, prior.source)) return prior.row.generation === generation ? prior.row : freezeSnapshot({ ...prior.row, generation });
    const detached = detachActivityItem(item, cleanDetail);
    return freezeSnapshot({ ...detached, actions: detached.actions ?? [], key: activityKey(providerId, item.id), providerId, generation });
  });
};
// Admission and its acknowledgment refer to one serialized transition. An identical
// publication is acknowledged without replacing the snapshot or waking renderers.
const admit = Effect.fnUntraced(function* (old: State, event: ActivityEnvelope) {
  const { token, providerId, operation, invoke, acknowledge, getDetail } = event;
  const notices: Acknowledgement[] = [];
  const result = (next: State) => [{ notices, updated: next !== old }, next] as const;
  if (old.closed || old.retired.has(token)) return result(old);
  const current = old.providers.get(providerId);
  const registered = current?.token === token;
  if (operation !== "register" && !registered) return result(old);
  if (operation === "revoke") {
    const providers = new Map(old.providers);
    providers.delete(providerId);
    if (current) notices.push([current, false]);
    return result({ ...old, providers, retired: new Set(old.retired).add(token), rows: withoutProviderRows(old.rows, providerId) });
  }
  const sources = decodeSnapshotItems(event.items);
  const starting = decodeStarting(event.starting === undefined ? 0 : event.starting);
  if (!sources || starting === undefined || !consistentSnapshot(sources)) return yield* invalid();
  if (registered && current.starting === starting && sameItems(current.sources, sources)) {
    notices.push([current, true]);
    return result(old);
  }
  let identity: ProviderIdentity;
  const retired = new Set(old.retired);
  if (registered) identity = current;
  else {
    if (!invoke || !acknowledge || (!current && old.providers.size >= 32) || old.serial >= 4096) return result(old);
    identity = { token, generation: old.serial + 1, invoke, acknowledge, ...(getDetail && { getDetail }) };
    if (current) {
      retired.add(current.token);
      notices.push([current, false]);
    }
  }
  const items = cleanedRows(providerId, identity.generation, sources, current);
  const provider = { ...identity, items, sources, starting };
  const providers = new Map(old.providers).set(providerId, provider);
  notices.push([provider, true]);
  const live = Arr.flatMap([...providers.values()], (entry) => entry.items);
  const rows = Arr.map(retainActivity(old.rows, live), freezeSnapshot);
  return result({ ...old, serial: Math.max(old.serial, identity.generation), providers, retired, rows });
});
const startingWork = (item: ActivityItem) => item.kind === "agent" && item.status === "pending";
const currentRow = (rows: readonly ActivityRow[], request: ActivityDetailRequest) =>
  rows.find((row) => row.key === request.key && !row.retained && row.generation === request.generation && row.revision === request.revision);
export class ActivityService extends Context.Service<ActivityService, ActivityServiceContract>()("pi-cosmic-ui/activity/service/ActivityService") {
  static make = Effect.fn("ActivityService.make")(function* (options: ActivityServiceOptions) {
    const state = yield* frozenProjection<State, ActivityViewSnapshot>(
      { closed: false, serial: 0, providers: new Map(), retired: new Set(), rows: [] },
      (value) => ({
        rows: value.rows,
        closed: value.closed,
        starting: Arr.reduce([...value.providers.values()], 0, (count, provider) => count + (provider.starting || Arr.countBy(provider.items, startingWork))),
      }),
      (view) => {
        // A detached host cannot veto revocation by failing its final repaint.
        if (view.closed) invokeBestEffort(() => options.publish(view.rows, view.starting));
        else options.publish(view.rows, view.starting);
      },
    ).pipe(Effect.mapError(failed));
    const changed = bestEffort(() => options.changed?.());
    const withdraw = (event: ActivityEnvelope) =>
      state
        .transition((old) => {
          const provider = old.providers.get(event.providerId);
          if (provider?.token !== event.token) return Effect.succeed([event.acknowledge, old] as const);
          const providers = new Map(old.providers).set(event.providerId, { ...provider, items: [], sources: [], starting: 0 });
          return Effect.succeed([provider.acknowledge, { ...old, providers, rows: withoutProviderRows(old.rows, event.providerId) }] as const);
        })
        .pipe(
          Effect.tap(() => changed),
          Effect.flatMap((acknowledge) => (acknowledge ? bestEffort(() => acknowledge(false)) : Effect.void)),
          Effect.ignore,
        );
    const receive = Effect.fn("ActivityService.receive")(
      function* (event: ActivityEnvelope) {
        const { notices, updated } = yield* state.transition((old) => admit(old, event)).pipe(Effect.mapError(asActivityError));
        for (const [provider, available] of notices) {
          if (available && (yield* state.getState).providers.get(event.providerId) !== provider) continue;
          yield* bestEffort(() => provider.acknowledge(available));
        }
        if (updated) yield* changed;
      },
      (effect, event) => effect.pipe(Effect.tapError((error) => (error.reason === "invalid" ? withdraw(event) : Effect.void))),
    );
    const checkedRow = (request: ActivityDetailRequest): ActivityRow => {
      const row = currentRow(state.getSnapshot().rows, request);
      if (!row) throw stale();
      return row;
    };
    const providerFor = (request: ActivityDetailRequest) =>
      Effect.flatMap(state.getState, (current) => {
        const row = currentRow(current.rows, request);
        const provider = row && current.providers.get(row.providerId);
        return row && provider ? Effect.succeed({ provider, row }) : Effect.fail(stale());
      });
    const invoke = Effect.fn("ActivityService.invoke")(function* (request: ActivityActionRequest) {
      const { provider, row } = yield* providerFor(request);
      yield* Effect.tryPromise({
        try: (signal) => {
          const actions = checkedRow(request).actions;
          if (!actions || !Arr.some(actions, (action) => action.id === request.actionId)) throw stale();
          return Promise.resolve<unknown>(provider.invoke(row.id, request.actionId, request.revision, signal));
        },
        catch: asActivityError,
      });
    });
    const detail = Effect.fn("ActivityService.detail")(function* (request: ActivityDetailRequest) {
      const { provider, row } = yield* providerFor(request);
      const getDetail = provider.getDetail;
      if (!getDetail) return plainActivityDetail(row.detail ?? "");
      const content = yield* Effect.tryPromise({
        try: (signal) => {
          checkedRow(request);
          return Promise.resolve<unknown>(getDetail(row.id, request.revision, signal));
        },
        catch: asActivityError,
      });
      return yield* Effect.try({
        try: () => {
          checkedRow(request);
          const decoded = decodeActivityDetail(content);
          if (!decoded) throw invalid();
          return decoded;
        },
        catch: asActivityError,
      });
    });
    yield* Effect.addFinalizer(() =>
      state
        .transition((old) =>
          Effect.gen(function* () {
            for (const provider of old.providers.values()) yield* bestEffort(() => provider.acknowledge(false));
            return [undefined, { ...old, closed: true, providers: new Map(), retired: new Set(), rows: [] }] as const;
          }),
        )
        .pipe(Effect.orDie),
    );
    const service = { receive, invoke, detail } satisfies ActivityServiceContract;
    const connect = options.connect;
    if (connect) yield* Effect.acquireRelease(Effect.try({ try: () => connect(service), catch: failed }), (release) => bestEffort(release));
    const tick = options.tick;
    if (tick) {
      const updateClock = Effect.flatMap(Clock.currentTimeMillis, (now) => bestEffort(() => tick(now)));
      yield* updateClock;
      const step = Effect.suspend(() => {
        const { rows, starting } = state.getSnapshot();
        const animated = starting > 0 || Arr.some(rows, (row) => row.status === "running" || row.status === "pending");
        return Effect.sleep(animated ? `${SPINNER_FRAME_MS} millis` : "1 second").pipe(Effect.andThen(updateClock));
      });
      yield* Effect.forkScoped(Effect.forever(step));
    }
    return service;
  });
  static layer = (options: ActivityServiceOptions) => Layer.effect(ActivityService, ActivityService.make(options));
}
