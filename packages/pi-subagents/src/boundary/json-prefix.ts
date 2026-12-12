import * as Predicate from "effect/Predicate";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import * as Schema from "effect/Schema";
import * as Arr from "effect/Array";

type JsonPrefixScalar = string | boolean;

const decodeJsonString = decodeUnknownOrUndefined(Schema.fromJsonString(Schema.String));

/**
 * Reads the string and boolean leaves that a truncated JSON document exposes before it was cut, keyed by dotted path such as `message.content.0.tool_use_id`.
 * Scanning stops at the first incomplete or invalid token, so a leaf is reported only when its whole value is present.
 */
export const jsonPrefixScalars = (text: string): ReadonlyMap<string, JsonPrefixScalar> => {
  const scalars = new Map<string, JsonPrefixScalar>();
  // Each open container contributes its current key (object) or index (array) to the path.
  const path: Array<string | number> = [];
  const dottedPath = () => Arr.join(Arr.map(path, String), ".");
  let position = 0;
  const take = (pattern: RegExp): string | undefined => {
    const sticky = new RegExp(pattern.source, "y");
    sticky.lastIndex = position;
    const match = sticky.exec(text)?.[0];
    if (match !== undefined) position = sticky.lastIndex;
    return match;
  };
  const takeString = () => decodeJsonString(take(/"(?:[^"\\]|\\.)*"/));
  let expect: "first" | "next" | "value" | "separator" = "value";
  for (;;) {
    take(/[ \t\r\n]*/);
    const parent = path.at(-1);
    const object = Predicate.isString(parent);
    const next = text[position];
    if (parent !== undefined && (expect === "first" || expect === "separator") && next === (object ? "}" : "]")) {
      path.pop();
      position++;
      expect = "separator";
      continue;
    }
    if (expect === "separator") {
      if (parent === undefined || next !== ",") break;
      position++;
      if (!object) path[path.length - 1] = parent + 1;
      expect = "next";
      continue;
    }
    if (expect !== "value" && object) {
      const key = takeString();
      take(/[ \t\r\n]*/);
      if (key === undefined || text[position] !== ":") break;
      position++;
      path[path.length - 1] = key;
      expect = "value";
      continue;
    }
    if (next === "{" || next === "[") {
      path.push(next === "{" ? "" : 0);
      position++;
      expect = "first";
      continue;
    }
    if (next === '"') {
      const value = takeString();
      if (value === undefined) break;
      scalars.set(dottedPath(), value);
    } else {
      const literal = take(/true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (literal === undefined) break;
      if (literal === "true" || literal === "false") scalars.set(dottedPath(), literal === "true");
    }
    expect = "separator";
  }
  return scalars;
};
