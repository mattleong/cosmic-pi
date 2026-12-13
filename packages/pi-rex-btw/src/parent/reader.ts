import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { nodeErrorCode } from "pi-cosmic-core/platform/errors";
import { nodeFsConstants, nodeFsPromises } from "pi-cosmic-core/platform/node-builtins";
import { ParentReadFailureReason, READ_WINDOW_BYTES, scanParentConversation } from "./transcript.ts";
import type { ParentReference } from "../launch.ts";

const BLOCK_BYTES = 64 * 1024;

export class ParentTranscriptError extends Schema.TaggedError<ParentTranscriptError, { readonly brand: unique symbol }>()("ParentTranscriptError", {
  reason: ParentReadFailureReason,
}) {}

const attempt = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => ParentTranscriptError.make({ reason: nodeErrorCode(cause) === "ENOENT" ? "missing" : "unreadable" }) });

type OpenedFile = Awaited<ReturnType<typeof nodeFsPromises.open>>;

const readWindow = Effect.fnUntraced(function* (handle: OpenedFile, parentId: string, messages: number) {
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
      const { bytesRead } = yield* attempt(() => handle.read(bytes, offset, bytes.length - offset, position + offset));
      // A concurrent truncation left a gap. Never join fragments from opposite sides of it.
      if (bytesRead === 0) return scan.finish();
      offset += bytesRead;
    }
    if (scan.readBlock(bytes, position === 0)) return scan.finish();
    end = position;
  }
  const conversation = scan.finish();
  // Without reaching the branch root, a window full of one record or metadata can't prove emptiness.
  if (start > 0 && conversation.items.length === 0) return yield* ParentTranscriptError.make({ reason: "windowLimit" });
  return conversation;
});

/** Read the parent's current branch without following a final link. */
export const readParentConversation = Effect.fn("ParentTranscript.read")(function* (parent: ParentReference, messages: number) {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = nodeFsConstants;
  return yield* Effect.acquireUseRelease(
    attempt(() => nodeFsPromises.open(parent.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)),
    (handle) => readWindow(handle, parent.id, messages),
    (handle) => attempt(() => handle.close()).pipe(Effect.catch(() => Effect.logWarning("Couldn't close the parent transcript."))),
  );
});
