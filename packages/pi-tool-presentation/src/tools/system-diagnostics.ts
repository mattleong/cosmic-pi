export { shellDiagnosticCause } from "pi-cosmic-core/platform/process-diagnostics";
import * as Str from "effect/String";

/** Human wording for operating-system diagnostics. Raw text stays in expanded detail; these helpers only choose the short collapsed message. */

const ERRNO_MESSAGES: ReadonlyMap<string, string> = new Map([
  ["ENOENT", "File not found"],
  ["EACCES", "Permission denied"],
  ["EPERM", "This operation is not permitted"],
  ["EISDIR", "The target is a folder"],
  ["ENOTDIR", "The target is not a folder"],
  ["EEXIST", "The file already exists"],
  ["ENOTEMPTY", "The folder is not empty"],
  ["ENOSPC", "The disk is full"],
  ["EROFS", "The file system is read-only"],
  ["EMFILE", "Too many open files"],
  ["ENAMETOOLONG", "The path is too long"],
]);

// Node prints `ENOENT: no such file or directory, open '…'`, optionally behind an `Error:` prefix.
const NODE_ERRNO = /^(?:[A-Za-z]*Error(?: \[[A-Z0-9_]+\])?:\s*)?(E[A-Z]+):(?:\s|$)/u;

/** `File not found` for Node filesystem errors such as `ENOENT: no such file or directory, …`. */
export function errnoMessage(text: string): string | undefined {
  const line = Str.split(text, "\n").find((candidate) => Str.isNonEmpty(Str.trim(candidate)));
  const code = line === undefined ? undefined : NODE_ERRNO.exec(Str.trim(line))?.[1];
  return code === undefined ? undefined : ERRNO_MESSAGES.get(code);
}
