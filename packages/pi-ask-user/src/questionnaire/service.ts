import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import type * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { acquireAsyncQuestionnaires, type AsyncDelivery } from "./async-service.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { cancelQuestionnaire } from "./reducer.ts";
import { acquireQuestionnaireQueue } from "./queue.ts";
import type { AskUserRequest } from "./schema.ts";
import type { AskUserHostError, AskUserRuntimeClosedError } from "./errors.ts";
import type { AskUserOutcome } from "./model.ts";
import { normalizeAskUserRequest, validateAskUserRequest } from "./validation.ts";

export interface QuestionnairePresence {
  readonly opened: Deferred.Deferred<void, AskUserHostError | AskUserRuntimeClosedError>;
  readonly visibility: Queue.Enqueue<"open" | "hidden">;
}

export type AskUserHost = (request: AskUserRequest, presence?: QuestionnairePresence, queued?: boolean) => Effect.Effect<AskUserOutcome, AskUserHostError>;

type PresentHere = (request: AskUserRequest) => Effect.Effect<AskUserOutcome, AskUserHostError>;
type BlockingPresentation = (request: AskUserRequest, presentHere: PresentHere) => ReturnType<PresentHere>;

export interface QuestionnaireActivity {
  readonly admitted: (id: string, request: AskUserRequest, cancel: Effect.Effect<void>) => Effect.Effect<void>;
  readonly presenting: (id: string) => Effect.Effect<void>;
  readonly settled: (id: string, outcome: "submitted" | "cancelled" | "failed") => Effect.Effect<void>;
  readonly removed: (id: string) => Effect.Effect<void>;
}

export const noQuestionnaireActivity: QuestionnaireActivity = {
  admitted: () => Effect.void,
  presenting: () => Effect.void,
  settled: () => Effect.void,
  removed: () => Effect.void,
};

// Activity is a projection: it must never strand a ticket or prevent an answer reaching its waiter.
const observe = (publish: () => Effect.Effect<void>) =>
  Effect.suspend(publish).pipe(Effect.catchDefect(() => Effect.logWarning("Questionnaire activity update failed.")));

const makeService = Effect.fn("AskUserService.make")(function* (
  host: AskUserHost,
  delivery?: AsyncDelivery,
  idPrefix: string = "ask",
  observer: QuestionnaireActivity = noQuestionnaireActivity,
) {
  const activity: QuestionnaireActivity = {
    admitted: (...args) => observe(() => observer.admitted(...args)),
    presenting: (id) => observe(() => observer.presenting(id)),
    settled: (id, outcome) => observe(() => observer.settled(id, outcome)),
    removed: (id) => observe(() => observer.removed(id)),
  };
  const queue = yield* acquireQuestionnaireQueue;
  const blockingCount = yield* Ref.make(0);
  const async = yield* acquireAsyncQuestionnaires(host, queue, delivery, idPrefix, activity);
  // Registered last so admission closes before the async scope interrupts presenters.
  yield* Effect.addFinalizer(() => queue.close);
  const askRequest = Effect.fn("AskUserService.ask")(function* (
    request: AskUserRequest,
    shown: Effect.Effect<void> = Effect.void,
    present: BlockingPresentation = (asked, here) => here(asked),
  ) {
    const normalized = normalizeAskUserRequest(request);
    const validationError = validateAskUserRequest(normalized);
    if (validationError) return yield* validationError;
    // Already inside this session's turn: a pane fallback must open here without requeueing.
    const presentHere: PresentHere = (asked) => shown.pipe(Effect.andThen(() => host(asked, undefined, true)));
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const ticket = yield* queue.admit;
        const id = `${idPrefix}-blocking-${yield* Ref.updateAndGet(blockingCount, (n) => n + 1)}`;
        const cancel = yield* Deferred.make<void>();
        const admitted = activity.admitted(id, normalized, Effect.asVoid(Deferred.succeed(cancel, undefined)));
        const show = activity.presenting(id).pipe(Effect.andThen(() => present(normalized, presentHere)));
        const cancelled = Deferred.await(cancel).pipe(Effect.as(cancelQuestionnaire()));
        return yield* restore(admitted.pipe(Effect.andThen(Effect.raceFirst(ticket.run(show), cancelled)))).pipe(
          Effect.onExit((exit) => activity.settled(id, Exit.isSuccess(exit) ? exit.value.outcome : Exit.hasInterrupts(exit) ? "cancelled" : "failed")),
          Effect.ensuring(ticket.close),
        );
      }),
    );
  });
  return {
    /** `shown` runs as the questionnaire opens, after any earlier ones in the queue close. */
    ask: askRequest,
    startAsync: async.start,
    controlAsync: async.control,
  };
});
export class AskUserService extends Context.Service<AskUserService, Readonly<Effect.Success<ReturnType<typeof makeService>>>>()(
  "pi-ask-user/questionnaire/service/AskUserService",
) {
  static layer(...args: Parameters<typeof makeService>): Layer.Layer<AskUserService> {
    return Layer.effect(this, makeService(...args));
  }
}
