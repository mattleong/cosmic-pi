import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { nodeFsConstants, nodeFsPromises } from "pi-cosmic-core/platform/node-builtins";
import {
  ParentReadFailureReason,
  READ_WINDOW_BYTES,
  scanParentConversation,
  type ParentConversation,
} from "./transcript.ts";
import type { ParentReference } from "../launch.ts";

const BLOCK_BYTES = 64 * 1024;

export class ParentTranscriptError extends Schema.TaggedError<
  ParentTranscriptError,
  { readonly brand: unique symbol }
>()("ParentTranscriptError", { reason: ParentReadFailureReason }) {}

const isMissing = Schema.is(Schema.Struct({ code: Schema.Literal("ENOENT") }));

const attempt = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) =>
      ParentTranscriptError.make({ reason: isMissing(cause) ? "missing" : "unreadable" }),
  });

type OpenedFile = Awaited<ReturnType<typeof nodeFsPromises.open>>;

const readWindow = Effect.fnUntraced(function* (
  handle: OpenedFile,
  parentId: string,
  messages: number,
) {
  const stat = yield* attempt(() => handle.stat());
  if (!stat.isFile()) return yield* ParentTranscriptError.make({ reason: "unreadable" });
  const scan = scanParentConversation(parentId, messages);
  const start = Math.max(0, stat.size - READ_WINDOW_BYTES);
  let end = stat.size;
  while (end > start) {
    const position = Math.max(start, end - BLOCK_BYTES);
    const bytes = new Uint8Array(end - position);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = yield* attempt(() =>
        handle.read({
          buffer: bytes,
          offset,
          length: bytes.length - offset,
          position: position + offset,
        }),
      );
      // A concurrent truncation left a gap. Never join fragments from opposite sides of it.
      if (bytesRead === 0) return scan.finish();
      offset += bytesRead;
    }
    if (scan.readBlock(bytes, position === 0)) return scan.finish();
    end = position;
  }
  const conversation = scan.finish();
  // Without reaching the branch root, a window full of one record or metadata can't prove emptiness.
  if (start > 0 && conversation.items.length === 0)
    return yield* ParentTranscriptError.make({ reason: "windowLimit" });
  return conversation;
});

export interface ParentTranscriptContract {
  /** The latest `messages` on the parent's current branch, read without following a final link. */
  readonly read: (
    parent: ParentReference,
    messages: number,
  ) => Effect.Effect<ParentConversation, ParentTranscriptError>;
}

export class ParentTranscript extends Context.Service<ParentTranscript, ParentTranscriptContract>()(
  "pi-rex-btw/parent/reader/ParentTranscript",
) {
  static readonly layer = Layer.succeed(
    this,
    ParentTranscript.of({
      read: Effect.fn("ParentTranscript.read")(function* (parent, messages) {
        return yield* Effect.acquireUseRelease(
          attempt(() =>
            nodeFsPromises.open(
              parent.path,
              nodeFsConstants.O_RDONLY | nodeFsConstants.O_NONBLOCK | nodeFsConstants.O_NOFOLLOW,
            ),
          ),
          (handle) => readWindow(handle, parent.id, messages),
          (handle) => attempt(() => handle.close()).pipe(Effect.ignore),
        );
      }),
    }),
  );
}
