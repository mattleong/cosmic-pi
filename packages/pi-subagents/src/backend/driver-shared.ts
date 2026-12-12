import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { formatBytes } from "pi-cosmic-core/display";
import type { OversizedLine } from "../boundary/bounded-line-parser.ts";
import { jsonPrefixScalars } from "../boundary/json-prefix.ts";
import { MAX_PROCESS_LINE_BYTES } from "../boundary/process-transport.ts";
import type { BackendEvent } from "./model.ts";
import { SubagentProtocolError, type SubagentError } from "../run/errors.ts";

export const protocolError = (message: string): SubagentProtocolError => SubagentProtocolError.make({ message });

/** Stands in for tool output whose transport line exceeded the limit. */
export const omittedOutputPreview = (bytes: number): string =>
  `Output not shown: ${formatBytes(bytes)} exceeds the ${formatBytes(MAX_PROCESS_LINE_BYTES)} line limit.`;

export const oversizedLineError = (line: OversizedLine): BackendEvent => {
  const type = jsonPrefixScalars(line.prefix).get("type");
  const event = Predicate.isString(type) ? `${type} event` : "unrecognized line";
  return {
    type: "protocol_error",
    message: `Subagent emitted a ${formatBytes(line.bytes)} ${event}, over the ${formatBytes(MAX_PROCESS_LINE_BYTES)} line limit.`,
  };
};

/** Request ids are independent per transport. Only a request's own finalizer can retire its slot. */
export const requestRegistry = <Response, Header = undefined>() => {
  type Pending = { header: Header; deferred: Deferred.Deferred<Response, SubagentError> };
  const entries = new Map<string, Pending>();
  let sequence = 0;
  const request = (
    prefix: string,
    header: Header,
    send: (id: string) => Effect.Effect<void, SubagentError>,
    timeoutError: () => SubagentError,
    duration: Duration.Input,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const id = `${prefix}-${++sequence}`;
        const deferred = Deferred.makeUnsafe<Response, SubagentError>();
        entries.set(id, { header, deferred });
        return { id, deferred };
      }),
      ({ deferred, id }) => {
        // A response can arrive before a send settles, so either one settles the request.
        const response = Deferred.await(deferred);
        return Effect.raceFirst(send(id).pipe(Effect.andThen(response)), response).pipe(
          Effect.timeoutOrElse({ duration, orElse: () => Effect.fail(timeoutError()) }),
        );
      },
      ({ id, deferred }) =>
        Effect.sync(() => {
          if (entries.get(id)?.deferred === deferred) entries.delete(id);
        }),
    );
  return {
    request,
    get: (id: string) => entries.get(id),
    cancel: (error: SubagentError) => {
      for (const { deferred } of entries.values()) Deferred.doneUnsafe(deferred, Effect.fail(error));
      entries.clear();
    },
  };
};
