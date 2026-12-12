import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { sanitizeDiagnosticError } from "pi-cosmic-core/security";

export const containCommandFailure = <A, E extends { readonly message: string }, R>(
  effect: Effect.Effect<A, E, R>,
  ctx: ExtensionContext,
  messages: { readonly failed: (sanitized: string) => string; readonly unexpected: string; readonly defect: string },
  isCurrent: () => boolean = () => true,
): Effect.Effect<Option.Option<A>, never, R> => {
  const warn = (message: () => string) =>
    Effect.sync(() => {
      if (isCurrent()) notifyAtHostBoundary(ctx, message(), "warning");
      return Option.none();
    });
  return effect.pipe(
    Effect.asSome,
    Effect.catch((error) => warn(() => messages.failed(sanitizeDiagnosticError(error.message)))),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.succeedNone
        : Effect.andThen(
            Effect.logError(messages.defect),
            warn(() => messages.unexpected),
          ),
    ),
  );
};
