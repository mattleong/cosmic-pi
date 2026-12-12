import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

export interface RefreshRequest {
  readonly notify?: boolean;
  readonly force?: boolean;
}

interface State<E> {
  readonly active: Deferred.Deferred<void, E> | undefined;
  readonly queued: RefreshRequest | undefined;
}

const mergeRefreshRequest = (
  current: RefreshRequest | undefined,
  next: RefreshRequest,
): RefreshRequest => ({
  notify: current?.notify === true || next.notify === true,
  force: current?.force === true || next.force === true,
});

export const createRefreshCoordinator = Effect.fn("RefreshCoordinator.create")(function* <
  E = never,
>() {
  const idle: State<E> = { active: undefined, queued: undefined };
  const state = yield* Ref.make(idle);

  const run = <R>(
    request: RefreshRequest,
    operation: (request: RefreshRequest) => Effect.Effect<void, E, R>,
  ): Effect.Effect<void, E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const candidate = yield* Deferred.make<void, E>();
        const claimed = { active: candidate, queued: undefined };
        const done = yield* Ref.modify(state, ({ active, queued }) =>
          active
            ? ([active, { active, queued: mergeRefreshRequest(queued, request) }] as const)
            : ([candidate, claimed] as const),
        );
        if (done !== candidate) return yield* restore(Deferred.await(done));

        const work = Effect.gen(function* () {
          let pending: RefreshRequest | undefined = request;
          while (pending !== undefined) {
            yield* operation(pending);
            pending = yield* Ref.modify(state, (current) => {
              if (current.active !== candidate) return [undefined, current] as const;
              return [current.queued, current.queued ? claimed : idle] as const;
            });
          }
        });
        return yield* restore(work).pipe(
          Effect.onExit((exit) =>
            Ref.update(state, (current) => (current.active === candidate ? idle : current)).pipe(
              Effect.andThen(Deferred.done(candidate, exit)),
              Effect.asVoid,
            ),
          ),
        );
      }),
    );

  return { run } as const;
});
