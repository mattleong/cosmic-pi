import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import * as Rec from "effect/Record";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { type HostValue } from "../../shared/untrusted-value";
import { escapeControlChars } from "../../shared/terminal-text";

export function fallbackArguments(args: HostValue | undefined): string[] {
  return invokeHostCallback(() => {
    if (args === undefined || args === null) return [];
    if (Predicate.isObject(args) && Rec.keys(args).length === 0) return [];
    const json = JSON.stringify(args, null, 2);
    return json === undefined ? [] : Str.split(escapeControlChars(json), "\n");
  }, []);
}
