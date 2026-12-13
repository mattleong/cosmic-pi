import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { hostObject, ownField, type HostObject } from "pi-tool-presentation/rendering";

export function stringArg(args: HostObject | undefined, name: string): string {
  const value = ownField(args, name);
  return Predicate.isString(value) ? value : "";
}

export function getPathArg(args: HostObject | undefined): string {
  const path = ownField(args, "path") ?? ownField(args, "file_path");
  return Predicate.isString(path) ? path : "";
}

/**
 * Pi's validation coerces numeric strings before a tool runs, but renderers receive the raw arguments, so numeric fields accept finite numbers and trimmed
 * numeric strings alike.
 */
export function numericArg(args: HostObject | undefined, name: string): number | undefined {
  const value = ownField(args, name);
  const number = Predicate.isString(value) && Str.trim(value) !== "" ? Number(value) : value;
  return Predicate.isNumber(number) && Number.isFinite(number) ? number : undefined;
}

export function hasReadLimit(args: HostObject | undefined): boolean {
  return numericArg(args, "limit") !== undefined;
}

export function getReadStartLine(args: HostObject | undefined): number {
  const offset = numericArg(args, "offset");
  return offset !== undefined && offset > 0 ? Math.floor(offset) : 1;
}

export function getReadLineRange(args: HostObject | undefined): string {
  const start = getReadStartLine(args);
  const limit = numericArg(args, "limit");
  if (!Number.isSafeInteger(start)) return "";
  if (limit !== undefined && Number.isSafeInteger(limit) && limit > 0 && limit - 1 <= Number.MAX_SAFE_INTEGER - start)
    return `:${start}-${start + (limit - 1)}`;
  return numericArg(args, "offset") === undefined ? "" : `:${start}`;
}

export interface EditPreviewOperation {
  oldText: string;
  newText: string;
}

export function editOperationInputs(args: HostObject | undefined): Array<HostObject | undefined> {
  const edits = ownField(args, "edits");
  return Arr.isArray(edits) ? Arr.map(edits, (edit) => hostObject(edit)) : [args];
}

/** Every requested replacement with both texts, including one that would change nothing. */
export function getEditOperations(args: HostObject | undefined): EditPreviewOperation[] {
  return Arr.flatMap(editOperationInputs(args), (edit) => {
    const oldText = ownField(edit, "oldText") ?? ownField(edit, "old_text");
    const newText = ownField(edit, "newText") ?? ownField(edit, "new_text");
    return Predicate.isString(oldText) && Predicate.isString(newText) ? [{ oldText, newText }] : [];
  });
}

/** Replacements a diff can show: those that change something. */
export function getEditPreviewOperations(args: HostObject | undefined): EditPreviewOperation[] {
  return Arr.filter(getEditOperations(args), ({ oldText, newText }) => oldText !== newText);
}
