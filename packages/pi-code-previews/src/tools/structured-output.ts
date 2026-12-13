import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { escapeControlChars } from "../shared/terminal-text";
import { visibleWidth } from "@earendil-works/pi-tui";

// Larger values stay as written: restructuring them would cost more than it helps.
const STRUCTURED_LIMIT = 64 * 1024;
const MAX_DEPTH = 12;

const json = Schema.fromJsonString(Schema.Json);
const decodeJson = decodeUnknownOrUndefined(json);
const encodeJson = Schema.encodeSync(json);
// Strip spacing between JSON tokens, never whitespace in quoted strings.
const compactJson = (text: string) =>
  Arr.join(
    Array.from(Fn.pipe(text, Str.matchAll(/"(?:[^"\\]|\\.)*"|[^\s"]+/gu)), (match) => match[0]),
    "",
  );

type Json = Schema.Json;

const isJsonArray = (value: Json): value is Schema.JsonArray => Arr.isArray(value);
const isJsonObject = (value: Json): value is Schema.JsonObject => Predicate.isObject(value) && !Arr.isArray(value);

const SCALAR_LOOKING = /^(?:true|false|null|-?\d[\d.eE+-]*)$/u;

/** One-line text for a scalar or empty container; multiline strings and containers get blocks. */
function scalarText(value: Json): string | undefined {
  if (Predicate.isString(value)) {
    if (Fn.pipe(value, Str.includes("\n"))) return undefined;
    const ambiguous = value === "" || value !== Str.trim(value) || SCALAR_LOOKING.test(value);
    return ambiguous ? encodeJson(value) : escapeControlChars(value);
  }
  if (value === null || Predicate.isNumber(value) || Predicate.isBoolean(value)) return String(value);
  if (isJsonArray(value) && value.length === 0) return "[]";
  if (isJsonObject(value) && Rec.isEmptyRecord(value)) return "{}";
  return undefined;
}

function paintScalar(theme: Theme, value: Json, text: string): string {
  if (value === null) return theme.fg("dim", text);
  if (Predicate.isNumber(value)) return theme.fg("mdLink", text);
  if (Predicate.isBoolean(value)) return theme.fg("syntaxType", text);
  return theme.fg("text", text);
}

const multilineString = (value: Json): readonly string[] | undefined =>
  Predicate.isString(value) && Fn.pipe(value, Str.includes("\n"))
    ? Arr.map(Str.split(Fn.pipe(value, Str.replace(/\r?\n$/u, "")), "\n"), escapeControlChars)
    : undefined;

const indent = (lines: readonly string[]): string[] => Arr.map(lines, (line) => `  ${line}`);

type Field = readonly [string, Json];

// Align short keys locally. Long labels shouldn't push every other value off a phone screen.
function fields(entries: readonly Field[], theme: Theme, depth: number): string[] {
  const keys = Arr.map(entries, ([key]) => (key === "" || /[\r\n\t]/u.test(key) || Str.trim(key) !== key ? encodeJson(key) : escapeControlChars(key)));
  const widest = Arr.reduce(keys, 0, (width, key) => Math.max(width, visibleWidth(key)));
  const align = widest <= 18 && entries.length > 1;
  return Arr.flatMap(entries, ([, item], index) => {
    const key = keys[index] ?? "";
    const label = theme.fg("syntaxVariable", key + (align ? "" : ":"));
    const inline = scalarText(item);
    if (inline === undefined) return [label, ...indent(jsonLines(item, theme, depth + 1))];
    const gap = align ? Fn.pipe(" ", Str.repeat(widest - visibleWidth(key) + 2)) : " ";
    return [label + gap + paintScalar(theme, item, inline)];
  });
}

function isPair(item: Json): item is [string, Json] {
  return isJsonArray(item) && item.length === 2 && Predicate.isString(item[0]);
}

/** Readable YAML-like lines for a JSON value; every key and value stays visible. */
function jsonLines(value: Json, theme: Theme, depth: number): string[] {
  const scalar = scalarText(value);
  if (scalar !== undefined) return [paintScalar(theme, value, scalar)];
  const text = multilineString(value);
  if (text) return Arr.map(text, (line) => theme.fg("text", line));
  if (depth >= MAX_DEPTH) return [theme.fg("toolOutput", escapeControlChars(encodeJson(value)))];
  if (isJsonArray(value) && Arr.every(value, isPair)) return fields(value, theme, depth);
  if (isJsonArray(value))
    return Arr.flatMap(value, (item) => {
      const [first = "", ...rest] = jsonLines(item, theme, depth + 1);
      return [`${theme.fg("muted", "- ")}${first}`, ...indent(rest)];
    });
  if (!isJsonObject(value)) return [];
  return fields(Rec.toEntries(value), theme, depth);
}

function structured(body: string): Json | undefined {
  const text = Str.trim(body);
  if (text.length > STRUCTURED_LIMIT || !/^[[{]/u.test(text)) return undefined;
  const value = decodeJson(text);
  return value !== undefined && (isJsonArray(value) || isJsonObject(value)) ? value : undefined;
}

export function structuredOutput(text: string, theme: Theme): string[] | undefined {
  const value = structured(text);
  if (value === undefined) return undefined;
  // A round trip must not discard duplicate keys, round numbers or lose their original notation.
  if (encodeJson(value) !== compactJson(text)) return undefined;
  return jsonLines(value, theme, 0);
}
