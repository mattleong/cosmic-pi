export { outputFailureLine, OUTPUT_FAILURE_LINE_LIMIT } from "pi-cosmic-core/platform/process-diagnostics";

const EXIT_MEANINGS = new Map([
  [126, "not executable"],
  [127, "command not found"],
  [130, "interrupted"],
  [137, "killed (possibly out of memory)"],
  [139, "crashed"],
  [143, "terminated"],
]);
const SIGNAL_MEANINGS = new Map([
  ["SIGABRT", "aborted"],
  ["SIGINT", "interrupted"],
  ["SIGKILL", "killed (possibly out of memory)"],
  ["SIGSEGV", "crashed"],
  ["SIGTERM", "terminated"],
]);

export function exitStatusMeaning(exitCode: number | null | undefined, signal?: string): string | undefined {
  return (
    (signal === undefined ? undefined : SIGNAL_MEANINGS.get(signal)) ?? (exitCode === null || exitCode === undefined ? undefined : EXIT_MEANINGS.get(exitCode))
  );
}

/**
 * A failed exit as its collapsed issue states it, the code and then its cause: `Exit 1: does-not-exist.txt not found`, or `Exit code 1` alone, which would
 * otherwise read like a label. The row's `✗` already says the command failed.
 */
export const exitIssueMessage = (exitCode: number, cause: string | undefined): string => (cause ? `Exit ${exitCode}: ${cause}` : `Exit code ${exitCode}`);
