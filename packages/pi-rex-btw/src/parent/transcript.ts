import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { safeTextPrefix } from "pi-cosmic-core/text";

/** Messages a read returns when the agent doesn't say. */
export const DEFAULT_PARENT_MESSAGES = 15;
/** The most messages one read returns; larger requests read this many. */
export const MAX_PARENT_MESSAGES = 50;
/** One read examines only the end of the parent's session file. */
export const READ_WINDOW_BYTES = 16 * 1024 * 1024;
export const ParentReadFailureReason = Schema.Literals(["missing", "unreadable", "windowLimit"]);

// Bounds keep one read's result small enough for the child's context and the saved transcript.
const MAX_TEXT_CHARS = 4_000;
const MAX_TOOL_INPUT_CHARS = 200;
const MAX_TOOL_SUBJECT_CHARS = 120;
const MAX_TOOL_OUTPUT_CHARS = 300;
export const MAX_RESULT_CHARS = 48_000;

/** Clamps a requested message count: absent, zero, or negative reads the default. */
export const parentMessageCount = (requested: number | undefined): number =>
  requested === undefined || !Number.isFinite(requested) || requested < 1
    ? DEFAULT_PARENT_MESSAGES
    : Math.min(MAX_PARENT_MESSAGES, Math.floor(requested));

const ToolUseSchema = Schema.Struct({
  name: Schema.String,
  /** The raw arguments as one clipped JSON line, for the agent. */
  input: Schema.String,
  /** The argument a person recognizes the call by, such as a command or path; may be empty. */
  subject: Schema.String,
  outcome: Schema.Literals(["done", "failed", "pending"]),
  output: Schema.String,
});
export type ToolUse = typeof ToolUseSchema.Type;

const ConversationItemSchema = Schema.Struct({
  role: Schema.Literals(["user", "assistant", "note", "shell", "summary"]),
  /** Where a note came from, such as another extension's message type. */
  source: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.String),
  text: Schema.String,
  tools: Schema.Array(ToolUseSchema),
});
export type ConversationItem = typeof ConversationItemSchema.Type;

/** What one read found: the latest messages, oldest first, and what came before them. */
export const ParentConversationSchema = Schema.Struct({
  parentId: Schema.String,
  requested: Schema.Int,
  items: Schema.Array(ConversationItemSchema),
  /** Earlier messages exist beyond this read. */
  earlier: Schema.Boolean,
  /** The parent compacted earlier messages into a summary, the first item. */
  compacted: Schema.Boolean,
  /** Older items within the requested count were left out to fit the result's character budget. */
  trimmedForSize: Schema.Boolean,
});
export type ParentConversation = typeof ParentConversationSchema.Type;

// Pi's session entries, decoded only as far as a reader needs. Anything else is skipped.
const TextPart = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
const ToolCallPart = Schema.Struct({
  type: Schema.Literal("toolCall"),
  id: Schema.String,
  name: Schema.String,
  arguments: Schema.optionalKey(Schema.Json),
});
const OtherPart = Schema.Struct({ type: Schema.String });
const Part = Schema.Union([TextPart, ToolCallPart, OtherPart]);
const Content = Schema.Union([Schema.String, Schema.Array(Part)]);

const UserMessage = Schema.Struct({ role: Schema.Literal("user"), content: Content });
const AssistantMessage = Schema.Struct({
  role: Schema.Literal("assistant"),
  content: Schema.Array(Part),
});
const ToolResultMessage = Schema.Struct({
  role: Schema.Literal("toolResult"),
  toolCallId: Schema.String,
  content: Content,
  isError: Schema.optionalKey(Schema.Boolean),
});
const ShellMessage = Schema.Struct({
  role: Schema.Literal("bashExecution"),
  command: Schema.String,
  output: Schema.String,
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
});
const CustomMessage = Schema.Struct({
  role: Schema.Literal("custom"),
  customType: Schema.String,
  content: Content,
  display: Schema.Boolean,
});
const Message = Schema.Union([
  UserMessage,
  AssistantMessage,
  ToolResultMessage,
  ShellMessage,
  CustomMessage,
]);

const Entry = Schema.Struct({
  type: Schema.String,
  id: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  timestamp: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.Unknown),
  summary: Schema.optionalKey(Schema.String),
  customType: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Content),
  display: Schema.optionalKey(Schema.Boolean),
});
type Entry = typeof Entry.Type;

const decodeOptions = { onExcessProperty: "ignore" } as const;
const decodeEntryLine = decodeUnknownOrUndefined(Schema.fromJsonString(Entry), decodeOptions);
const decodeMessage = decodeUnknownOrUndefined(Message, decodeOptions);

// The schema already stripped unknown fields from each part, including unrecognized variants.
const contentText = (content: typeof Content.Type): string =>
  Predicate.isString(content)
    ? content
    : Arr.join(
        Arr.flatMap(content, (part) => ("text" in part ? [part.text] : [])),
        "\n",
      );

const clip = (text: string, limit: number): string =>
  text.length <= limit
    ? text
    : `${safeTextPrefix(text, limit)}… (${text.length - limit} more characters)`;

const oneLine = (text: string, limit: number): string => {
  const flat = Fn.pipe(text, Str.replace(/\s+/gu, " "), Str.trim);
  return flat.length <= limit ? flat : `${safeTextPrefix(flat, limit)}…`;
};

const toolInput = (input: Schema.Json | undefined): string => {
  const encoded: string | undefined = Predicate.isString(input) ? input : JSON.stringify(input);
  return oneLine(encoded ?? "", MAX_TOOL_INPUT_CHARS);
};

// Arguments that name what a call acts on, in the order a person would look for them.
const SUBJECT_ARGUMENTS = [
  "command",
  "path",
  "file_path",
  "pattern",
  "query",
  "url",
  "name",
  "prompt",
  "message",
  "task",
] as const;

/** The call's subject: its first well-known string argument, else its first string argument. */
const toolSubject = (input: Schema.Json | undefined): string => {
  if (Predicate.isString(input)) return oneLine(input, MAX_TOOL_SUBJECT_CHARS);
  if (!Predicate.isObject(input)) return "";
  const subject = Arr.findFirst([...SUBJECT_ARGUMENTS, ...Rec.keys(input)], (key) => {
    const value = input[key];
    return Predicate.isString(value) && Str.isNonEmpty(Str.trim(value))
      ? Option.some(value)
      : Option.none();
  });
  return Option.match(subject, {
    onNone: () => "",
    onSome: (value) => oneLine(value, MAX_TOOL_SUBJECT_CHARS),
  });
};

interface ToolResult {
  readonly failed: boolean;
  readonly output: string;
}

const item = (
  role: ConversationItem["role"],
  entry: Entry,
  text: string,
  tools: ReadonlyArray<ToolUse> = [],
  source?: string,
): ConversationItem => ({
  role,
  ...(source !== undefined && { source }),
  ...(entry.timestamp !== undefined && { at: entry.timestamp }),
  text: clip(Str.trim(text), MAX_TEXT_CHARS),
  tools,
});

/** Walking backwards, a tool's result arrives before the call that needs it. */
const entryItem = (
  entry: Entry,
  results: Map<string, ToolResult>,
): ConversationItem | undefined => {
  if (entry.type === "custom_message")
    return entry.display === true && entry.content !== undefined
      ? item("note", entry, contentText(entry.content), [], entry.customType)
      : undefined;
  if (
    (entry.type === "branch_summary" || entry.type === "compaction") &&
    entry.summary !== undefined
  )
    return item("summary", entry, entry.summary);
  if (entry.type !== "message") return undefined;
  const message = decodeMessage(entry.message);
  if (message === undefined) return undefined;
  switch (message.role) {
    case "user":
      return item("user", entry, contentText(message.content));
    case "assistant": {
      const tools = Arr.map(
        Arr.filter(message.content, (part) => "id" in part),
        (call): ToolUse => {
          const result = results.get(call.id);
          return {
            name: oneLine(call.name, MAX_TOOL_INPUT_CHARS),
            input: toolInput(call.arguments),
            subject: toolSubject(call.arguments),
            outcome: result === undefined ? "pending" : result.failed ? "failed" : "done",
            output: result?.output ?? "",
          };
        },
      );
      const text = contentText(message.content);
      return Str.isNonEmpty(Str.trim(text)) || tools.length > 0
        ? item("assistant", entry, text, tools)
        : undefined;
    }
    case "bashExecution":
      return item(
        "shell",
        entry,
        `$ ${message.command}\n${clip(message.output, MAX_TOOL_OUTPUT_CHARS)}`,
      );
    case "custom":
      return message.display
        ? item("note", entry, contentText(message.content), [], message.customType)
        : undefined;
    case "toolResult":
      if (!results.has(message.toolCallId)) {
        results.set(message.toolCallId, {
          failed: message.isError === true,
          output: oneLine(contentText(message.content), MAX_TOOL_OUTPUT_CHARS),
        });
      }
      return undefined;
    default:
      return undefined;
  }
};

const itemChars = (entry: ConversationItem): number =>
  entry.text.length +
  Arr.reduce(
    entry.tools,
    0,
    (total, tool) => total + tool.input.length + tool.subject.length + tool.output.length,
  );

/**
 * Consume contiguous blocks from EOF backwards. A line can span many blocks, even splitting
 * a UTF-8 code point. Keep its fragments as bytes and join them once, only when we reach the
 * preceding LF or the actual file start. The first fragment at a window cutoff is discarded.
 */
const reverseJsonl = (accept: (line: string) => boolean) => {
  const decoder = new TextDecoder();
  const fragments: Uint8Array[] = [];
  return (bytes: Uint8Array, atStart: boolean): boolean => {
    let end = bytes.length;
    while (end > 0) {
      const newline = bytes.lastIndexOf(0x0a, end - 1);
      const prefix = bytes.subarray(newline + 1, end);
      if (newline < 0 && !atStart) {
        fragments.push(prefix);
        return false;
      }
      const line =
        fragments.length === 0 ? prefix : Buffer.concat([prefix, ...Arr.reverse(fragments)]);
      fragments.length = 0;
      if (line.length > 0 && accept(decoder.decode(line))) return true;
      end = newline;
    }
    return false;
  };
};

/**
 * Follow only the newest entry's parent chain. readBlock returns true to stop reading.
 * Look past the last requested message for another counted message: state, summaries and
 * tool results don't count.
 */
export const scanParentConversation = (parentId: string, requested: number) => {
  const results = new Map<string, ToolResult>();
  const items: ConversationItem[] = [];
  let wanted: string | null | undefined;
  let counted = 0;
  let chars = 0;
  let compacted = false;
  let trimmedForSize = false;

  const readBlock = reverseJsonl((line) => {
    const entry = decodeEntryLine(line);
    if (entry === undefined || (wanted !== undefined && entry.id !== wanted)) return false;
    const next = entryItem(entry, results);
    if (next !== undefined) {
      if (next.role !== "summary") {
        if (counted >= requested) return true;
        counted++;
      }
      chars += itemChars(next);
      if (items.length > 0 && chars > MAX_RESULT_CHARS) {
        trimmedForSize = true;
        return true;
      }
      items.push(next);
    }
    compacted = entry.type === "compaction";
    wanted = entry.parentId;
    return compacted || wanted === null;
  });

  return {
    readBlock,
    finish: (): ParentConversation => ({
      parentId,
      requested,
      items: Arr.reverse(items),
      // An outstanding parent is either beyond the window or the first omitted entry.
      earlier: compacted || Predicate.isString(wanted),
      compacted,
      trimmedForSize,
    }),
  };
};
