import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import { nodeIsProxy } from "./platform/node-builtins.ts";
import { runtimeTypeName } from "./runtime-values.ts";
import * as Effect from "effect/Effect";
import * as MutableRef from "effect/MutableRef";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

export class ProjectionError extends Schema.TaggedError<
  ProjectionError,
  { readonly brand: unique symbol }
>()("ProjectionError", {
  path: Schema.String,
  message: Schema.String,
}) {}

interface FrozenProjection<State, Snapshot> {
  readonly getSnapshot: () => Snapshot;
  readonly getState: Effect.Effect<State>;
  readonly transition: <A, E, R>(
    update: (state: State) => Effect.Effect<readonly [A, State], E, R>,
  ) => Effect.Effect<A, E | ProjectionError, R>;
}

const isProjectionError = Schema.is(ProjectionError);

const projectionError = (path: string, message: string) => ProjectionError.make({ path, message });

/** A snapshot location, formatted only when a check fails. */
interface SnapshotPath {
  readonly parent: SnapshotPath | undefined;
  readonly key: string | number;
}

const rootPath: SnapshotPath = { parent: undefined, key: "$" };

const formatPath = ({ parent, key }: SnapshotPath): string => {
  if (!parent) return String(key);
  const prefix = formatPath(parent);
  return Predicate.isNumber(key) ? `${prefix}[${key}]` : `${prefix}.${key}`;
};

const unsupportedAt = (location: SnapshotPath, kind: string): never => {
  const path = formatPath(location);
  throw projectionError(path, `Projection snapshot value at ${path} is not plain data (${kind}).`);
};

function unsupportedChild(parent: SnapshotPath, key: string | number, kind: string): never {
  return unsupportedAt({ parent, key }, kind);
}

/**
 * Containers this copy of core validated, copied, and deeply froze. Their contents can no longer
 * change, so later snapshots reuse them by reference instead of validating and copying them again.
 */
const frozenByCore = new WeakSet<object>();

const checkedPrimitive = <Value>(
  value: Value,
  parent: SnapshotPath | undefined,
  key: string | number,
): Value => {
  if (Predicate.isNumber(value)) {
    if (!Number.isFinite(value)) unsupportedAt({ parent, key }, "non-finite number");
  } else if (
    !Predicate.isString(value) &&
    !Predicate.isBoolean(value) &&
    !Predicate.isNullish(value)
  )
    unsupportedAt({ parent, key }, runtimeTypeName(value));
  return value;
};

export const freezeSnapshot = <Snapshot>(snapshot: Snapshot): Snapshot => {
  if (!Predicate.isObjectOrArray(snapshot)) return checkedPrimitive(snapshot, undefined, "$");
  if (frozenByCore.has(snapshot)) return snapshot;
  // Preserve shared references, but reject cyclic ones and report the path back to the ancestor.
  const copies = new Map<object, object>();
  const active = new Map<object, SnapshotPath>();
  let firstProxy: object | undefined;
  const copyContainer = <Container extends object>(
    source: Container,
    parent: SnapshotPath,
  ): Container => {
    if (nodeIsProxy(source)) firstProxy ??= source;
    active.set(source, parent);
    const copied: Array<readonly [string | number, object]> = [];
    const array = Arr.isArray(source);
    const copyEntry = (key: string | number) => {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (!descriptor)
        unsupportedChild(parent, key, array ? "sparse array entry" : "missing property descriptor");
      if (!("value" in descriptor) || !descriptor.enumerable) {
        const reason = "value" in descriptor ? "non-enumerable property" : "accessor";
        unsupportedChild(parent, key, array ? "non-data array entry" : reason);
      }
      const value: unknown = descriptor.value;
      if (!Predicate.isObjectOrArray(value)) {
        checkedPrimitive(value, parent, key);
        return;
      }
      if (frozenByCore.has(value)) return;
      const ancestor = active.get(value);
      if (ancestor) unsupportedChild(parent, key, `cyclic reference to ${formatPath(ancestor)}`);
      copied.push([key, copies.get(value) ?? copyContainer(value, { parent, key })]);
    };
    if (array) {
      if (Reflect.ownKeys(source).length !== source.length + 1)
        unsupportedAt(parent, "array with extra or symbol-keyed properties");
      for (let index = 0; index < source.length; index++) copyEntry(index);
    } else {
      const prototype: unknown = Object.getPrototypeOf(source);
      if (prototype !== Object.prototype && prototype !== null) {
        const owner = Predicate.hasProperty(prototype, "constructor")
          ? prototype.constructor
          : undefined;
        unsupportedAt(parent, Predicate.isFunction(owner) ? owner.name : "non-plain object");
      }
      const keys = Reflect.ownKeys(source);
      if (!Arr.every(keys, Predicate.isString))
        return unsupportedAt(parent, "symbol-keyed property");
      for (const key of keys) copyEntry(key);
    }
    // Every entry is now known to be enumerable data. Spread defines an own `__proto__`
    // property as data rather than changing the record copy's prototype.
    const copy = array ? Object.assign([], source) : { ...source };
    for (const [key, child] of copied) Reflect.set(copy, key, child);
    active.delete(source);
    Object.freeze(copy);
    frozenByCore.add(copy);
    copies.set(source, copy);
    return copy;
  };
  const copy = copyContainer(snapshot, rootPath);
  // The structured clone this copy replaces rejected proxies once validation passed; cloning
  // the first one natively throws the same DataCloneError.
  if (firstProxy !== undefined) structuredClone(firstProxy);
  return copy;
};

const projectSnapshot = <State, Snapshot>(
  state: State,
  project: (state: State) => Snapshot,
): Effect.Effect<Snapshot, ProjectionError> =>
  Effect.try({
    try: () => freezeSnapshot(project(state)),
    catch: (error) =>
      isProjectionError(error)
        ? error
        : projectionError("$", "Unable to publish a plain immutable state snapshot."),
  });

export const frozenProjection = Effect.fn("Projection.frozenProjection")(function* <
  State,
  Snapshot,
>(
  initialState: State,
  project: (state: State) => Snapshot,
  publish: (snapshot: Snapshot) => void,
): Effect.fn.Return<FrozenProjection<State, Snapshot>, ProjectionError> {
  const initialSnapshot = yield* projectSnapshot(initialState, project);
  const state = yield* Ref.make(initialState);
  const lock = yield* Semaphore.make(1);
  const snapshot = MutableRef.make(initialSnapshot);
  yield* Effect.try({
    try: () => publish(initialSnapshot),
    catch: () => projectionError("$", "Unable to publish the initial snapshot."),
  });

  const transition: FrozenProjection<State, Snapshot>["transition"] = (update) =>
    lock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        const [result, next] = yield* update(current);
        // The published snapshot already projects an unchanged state.
        if (Object.is(next, current)) return result;
        const published = yield* projectSnapshot(next, project);
        yield* Effect.uninterruptible(
          Effect.try({
            try: () => {
              publish(published);
              MutableRef.set(snapshot, published);
            },
            catch: () => projectionError("$", "Unable to publish the snapshot."),
          }).pipe(Effect.andThen(Ref.set(state, next))),
        );
        return result;
      }),
    );

  return {
    getSnapshot: () => MutableRef.get(snapshot),
    getState: Ref.get(state),
    transition,
  };
});
