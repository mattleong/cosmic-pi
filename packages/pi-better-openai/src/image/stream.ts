import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as Sse from "effect/encoding/Sse";
import { sanitizeDiagnosticError } from "pi-cosmic-core/security";
import { type StreamingHttpError } from "pi-cosmic-core/platform/errors";
import { decodeImageStreamEvent, NO_REASON } from "./protocol.ts";
import { generationFailure, randomHex8, type ExtractedImageResult, type OpenAIImageError } from "./types.ts";

const MAX_IMAGE_RESPONSE_BYTES = 100 * 1024 * 1024;
const MAX_SSE_EVENT_CHARS = 80 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 16 * 1024;

const ProviderMessageSchema = Schema.Union([Schema.String, Schema.Struct({ message: Schema.String })]);
const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ error: ProviderMessageSchema }),
      Schema.Struct({ detail: ProviderMessageSchema }),
      Schema.Struct({ message: Schema.String }),
    ]),
  ),
);
const decodeSseJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));
const messageText = (message: typeof ProviderMessageSchema.Type) => (Predicate.isString(message) ? message : message.message);
const errorBodyReason = (text: string) => {
  const body = Option.getOrUndefined(decodeErrorBody(text));
  if (!body) return undefined;
  if ("error" in body) return Str.trim(messageText(body.error));
  return Str.trim("detail" in body ? messageText(body.detail) : body.message);
};

const leadingBytes = (body: Stream.Stream<Uint8Array, StreamingHttpError>, limit: number) => {
  let remaining = limit;
  return body.pipe(
    Stream.takeWhile(() => remaining > 0),
    Stream.map((chunk) => {
      const slice = chunk.subarray(0, remaining);
      remaining -= slice.byteLength;
      return slice;
    }),
  );
};

/**
 * Failure for a non-2xx reply. Only a bounded prefix of the body is read, and only the provider's JSON error message is reported, sanitized like mid-stream
 * provider errors.
 */
export const httpFailure = Effect.fn("OpenAIImage.httpFailure")(function* (status: number, body: Stream.Stream<Uint8Array, StreamingHttpError>) {
  const text = yield* leadingBytes(body, MAX_ERROR_BODY_BYTES).pipe(
    Stream.decodeText,
    Stream.mkString,
    Effect.timeout("1 second"),
    Effect.orElseSucceed(() => ""),
  );
  const reason = errorBodyReason(text);
  return yield* generationFailure(
    "request",
    reason ? `${Fn.pipe(sanitizeDiagnosticError(reason), Str.replace(/\.$/u, ""))} (HTTP ${status}).` : `OpenAI returned HTTP ${status}.`,
  );
});

export const parseImageSse = Effect.fn("OpenAIImage.parseSse")(function* (body: Stream.Stream<Uint8Array, StreamingHttpError>) {
  const fallbackId = `ig_${yield* randomHex8}`;
  let totalBytes = 0;
  let terminal: Effect.Effect<ExtractedImageResult, OpenAIImageError> | undefined;
  // A failed item carries no reason; keep reading so a later response failure can supply one.
  let imageFailed = false;
  const exhausted = () => (imageFailed ? generationFailure("response", NO_REASON) : generationFailure("stream", "OpenAI returned no completed image."));
  const pendingEvents: string[] = [];
  const parser = Sse.makeParser(
    (event) => {
      if (Predicate.isTagged(event, "Event")) pendingEvents.push(event.data);
    },
    { maxEventSize: MAX_SSE_EVENT_CHARS },
  );

  // Decode one event per effect so even a chunk full of blank events remains interruptible.
  const processData = Effect.fn("OpenAIImage.processSseData")(function* (source: string) {
    const data = Str.trim(source);
    if (!data) return true;
    if (data === "[DONE]") {
      terminal = exhausted();
      return false;
    }
    const raw = yield* decodeSseJson(data).pipe(Effect.mapError(() => generationFailure("stream", "OpenAI sent malformed JSON.")));
    const event = yield* decodeImageStreamEvent(raw, fallbackId).pipe(Effect.mapError(() => generationFailure("stream", "OpenAI sent a malformed event.")));
    if (Predicate.isTagged(event, "ImageFailed")) imageFailed = true;
    else if (Predicate.isTagged(event, "Failed")) terminal = generationFailure("response", sanitizeDiagnosticError(event.message));
    else if (Predicate.isTagged(event, "Image") && event.image.data && event.image.status === "completed") terminal = Effect.succeed(event.image);
    return !terminal;
  });

  const drainEvents = Effect.fn("OpenAIImage.drainSseEvents")(function* () {
    for (const source of pendingEvents) if (!(yield* processData(source))) return false;
    pendingEvents.length = 0;
    return true;
  });

  const feed = Effect.fn("OpenAIImage.feedSseParser")(function* (chunk: string) {
    if (parser.feed(chunk)) return yield* generationFailure("stream", "OpenAI sent an event that was too large.");
    return yield* drainEvents();
  });

  yield* body.pipe(
    Stream.mapEffect((bytes) => {
      totalBytes += bytes.byteLength;
      return totalBytes > MAX_IMAGE_RESPONSE_BYTES ? Effect.fail(generationFailure("stream", "OpenAI's response was too large.")) : Effect.succeed(bytes);
    }),
    Stream.decodeText,
    Stream.runForEachWhile(feed),
    Effect.catchTag("StreamingHttpError", () => Effect.fail(generationFailure("stream", "OpenAI's response broke off."))),
  );
  if (!terminal) yield* feed("\n\n");
  return yield* terminal ?? exhausted();
});
