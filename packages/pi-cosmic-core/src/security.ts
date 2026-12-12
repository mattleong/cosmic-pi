import * as Arr from "effect/Array";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fn from "effect/Function";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { clipText } from "./display.ts";
import { decodeUnknownOrUndefined } from "./schema/decode.ts";

const ANSI_ESCAPE_PATTERN = String.raw`\u001B\[[0-?]*[ -/]*[@-~]`;
const ANSI_ESCAPE_REGEXP = new RegExp(ANSI_ESCAPE_PATTERN, "g");
const CONTROL_CHARACTER_REGEXP = /\p{Cc}/u;
// Control characters other than newline and tab.
const CONTENT_CONTROL_CHARACTER_REGEXP = /[^\P{Cc}\n\t]/gu;
const DIAGNOSTIC_MAX_LENGTH = 500;
const REDACTED = "[REDACTED]";
const SENSITIVE_KEY_SUFFIX = /(?:token|apikey|accesskey|authorization|password|passwd|secret|privatekey|credentials?|accountid|teamid)$/;

interface DiagnosticSanitizerOptions {
  readonly maximumLength?: number;
}

export const hasControlCharacter = (value: string): boolean => CONTROL_CHARACTER_REGEXP.test(value);

const replaceContentControlCharacters = (value: string): string =>
  Fn.pipe(value, Str.replaceAll("\r\n", "\n"), Str.replaceAll("\r", "\n"), Str.replace(CONTENT_CONTROL_CHARACTER_REGEXP, " "));

export const stripAnsi = (value: string): string => Fn.pipe(value, Str.replace(ANSI_ESCAPE_REGEXP, ""));

// Scan once in code units. CSI runs through the first final byte; control strings end at
// BEL or ESC + backslash (also C1 ST for C1 strings). Unterminated sequences consume the tail.
// Other ESC pairs consume exactly one following code unit. Preserve newline and tab.
const TERMINAL_CONTROLS = new RegExp(
  Arr.join(
    [
      String.raw`(?:\x1b\[|\x9b)[^@-~]*[@-~]?`,
      String.raw`\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)`,
      String.raw`[\x90\x98\x9d-\x9f][\s\S]*?(?:\x07|\x9c|\x1b\\|$)`,
      String.raw`\x1b[\s\S]?|[\x00-\x08\x0b-\x1f\x7f-\x9f]`,
    ],
    "|",
  ),
  "g",
);

export const stripTerminalControls = (value: string): string => Fn.pipe(value, Str.replace(TERMINAL_CONTROLS, ""));

export const sanitizeTerminalLine = (text: string): string => Str.trim(Fn.pipe(stripTerminalControls(text), Str.replace(/\s+/g, " ")));

const redactSensitiveText = (message: string): string =>
  Fn.pipe(
    stripAnsi(message),
    Str.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"),
    Str.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]"),
    Str.replace(/\bacct_[A-Za-z0-9_-]{6,}\b/g, "acct_[REDACTED]"),
    Str.replace(
      /(["']?(?:access|access[_-]?token|access[_-]?key|refresh|refresh[_-]?token|token|api[_-]?key|authorization|password|passwd|secret|private[_-]?key|credentials?|account[_-]?id|team[_-]?id)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^,\s}\]]+)/gi,
      "$1[REDACTED]",
    ),
    Str.replace(/\[REDACTED\](?:\])+/g, REDACTED),
  );

const clipDiagnostic = (text: string, maximumLength = DIAGNOSTIC_MAX_LENGTH): string =>
  text.length <= maximumLength ? text : maximumLength > 1 ? clipText(text, maximumLength) : "…";

export const extractJwtClaim = <S extends Schema.ConstraintDecoder<unknown>>(token: string | undefined, payloadSchema: S): S["Type"] | undefined => {
  const payload = token === undefined ? undefined : Str.split(token, ".")[1];
  const source = payload ? Result.getOrUndefined(Base64Url.decodeString(payload)) : undefined;
  if (source === undefined) return undefined;
  return decodeUnknownOrUndefined(payloadSchema)(source);
};

export const redactedTokenSchema = (label: string) => Schema.RedactedFromValue(Schema.Trim.check(Schema.isMinLength(1)), { label });

export function maskIdentifier(value: string | undefined): string | undefined {
  const trimmed = value === undefined ? undefined : Str.trim(value);
  if (!trimmed) return undefined;
  return trimmed.length <= 8 ? "found" : `${Fn.pipe(trimmed, Str.slice(0, 4))}…${Fn.pipe(trimmed, Str.slice(-4))}`;
}

export function sanitizeDiagnosticError(message: string, options: DiagnosticSanitizerOptions = {}): string {
  const redacted = Str.trim(Fn.pipe(redactSensitiveText(message), Str.replace(/[\p{Cc} ]+/gu, " ")));
  return clipDiagnostic(redacted || "Unknown error.", options.maximumLength);
}

export function sanitizeDiagnosticContent(content: string, options: DiagnosticSanitizerOptions = {}): string {
  return clipDiagnostic(replaceContentControlCharacters(redactSensitiveText(content)), options.maximumLength);
}

export const isSensitiveDiagnosticKey = (key: string): boolean => {
  const normalized = Fn.pipe(key, Str.toLowerCase, Str.replace(/[^a-z0-9]/g, ""));
  return ["access", "auth", "refresh"].includes(normalized) || SENSITIVE_KEY_SUFFIX.test(normalized);
};

const redactNode = (seen: WeakSet<object>, depth: number) =>
  Match.type<unknown>().pipe(
    Match.when(Predicate.isString, (text): Schema.Json => sanitizeDiagnosticError(text)),
    Match.when(Predicate.isNull, (): Schema.Json => null),
    Match.when(Predicate.isBoolean, (flag): Schema.Json => flag),
    Match.when(Predicate.isNumber, (count): Schema.Json => (Number.isFinite(count) ? count : null)),
    Match.when(Predicate.isObjectOrArray, (container): Schema.Json => {
      if (depth >= 16 || seen.has(container)) return "[TRUNCATED]";
      seen.add(container);
      const child = redactNode(seen, depth + 1);
      try {
        if (Arr.isArray(container)) return Array.from(container, (entry) => child(entry));
        return Rec.fromEntries(Arr.map(Rec.toEntries(container), ([key, entry]) => [key, isSensitiveDiagnosticKey(key) ? REDACTED : child(entry)]));
      } catch {
        return "[UNREADABLE]";
      }
    }),
    Match.orElse((): Schema.Json => null),
  );

export const redactDiagnosticValue: ReturnType<typeof redactNode> = (value) => redactNode(new WeakSet(), 0)(value);
