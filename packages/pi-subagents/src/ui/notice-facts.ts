import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { sanitizeDiagnosticContent, sanitizeTerminalLine } from "pi-cosmic-core/security";
import type { SubagentCompletionNotification } from "../completions/protocol.ts";
import type { SubagentNextCandidate, SubagentReportArchive, SubagentWorkspaceOutcome } from "../run/model.ts";
import { workspaceOutcomeLabel } from "../tools/format.ts";
import { isTextFragment, joinFacts } from "../tools/text-fragments.ts";
import { writerFact } from "./run-facts.ts";
import * as Notices from "../messaging/notice-details.ts";
import { homeDisplayPath } from "./display-path.ts";
import { savedFileSize } from "../run/state.ts";

/** A saved report or failure file as a display fact, such as `Report file: <path> · 98 characters, 5 lines`. */
export const savedFileFact = (label: string, archive: SubagentReportArchive): string =>
  `${label}: ${sanitizeTerminalLine(homeDisplayPath(archive.path))} · ${savedFileSize(archive)}${archive.complete ? "" : " (cut at the archive limit)"}`;

/** A worktree writer's workspace and its outcome, such as `Worktree ws-1 · proposal: 3 files`. */
export const workspaceFact = (workspaceId: string, outcome: SubagentWorkspaceOutcome | undefined): string =>
  `Worktree ${sanitizeTerminalLine(workspaceId)}${outcome ? ` · ${workspaceOutcomeLabel(outcome)}` : ""}`;

/** A short human note on a finished writer's workspace, such as `proposal: 3 files, +12 −4`. */
export const workspaceNote = (outcome: SubagentWorkspaceOutcome | undefined): string =>
  outcome === undefined ? "changes ready for review" : workspaceOutcomeLabel(outcome);

/** A failed run's next route candidate as a display fact. */
export const nextCandidateFact = (next: SubagentNextCandidate): string =>
  next === "none"
    ? "Route has no further model candidates"
    : `Next route candidate: ${sanitizeTerminalLine(next.model)}${next.effort === "default" ? "" : `:${sanitizeTerminalLine(next.effort)}`}`;

/** A finished run's one line of short facts, then its saved files and next candidate. */
const completionFacts = (run: SubagentCompletionNotification) =>
  noticeFacts([
    joinFacts(
      sanitizeTerminalLine(run.id),
      run.profile ? sanitizeTerminalLine(run.profile) : undefined,
      run.workspaceId ? writerFact({ workspaceId: run.workspaceId, workspaceOutcome: run.workspaceOutcome }) : undefined,
      run.generation > 1 ? `assignment ${run.generation}` : undefined,
    ),
    run.reportArchive ? savedFileFact("Report file", run.reportArchive) : undefined,
    run.errorArchive ? savedFileFact("Failure file", run.errorArchive) : undefined,
    run.nextCandidate ? nextCandidateFact(run.nextCandidate) : undefined,
  ]);

/** The notice's content is redacted, so its display copies are too. */
const redacted = (text: string | undefined, limit: number): string | undefined =>
  text === undefined ? undefined : sanitizeDiagnosticContent(text, { maximumLength: limit + 2 });

/** A completed report too long for its file, which keeps only part of it. Tool rows warn about this, so a notice counts it as a warning too. */
export const reportPartlySaved = (run: SubagentCompletionNotification): boolean => run.outcome === "completed" && run.reportArchive?.complete === false;

/**
 * Where the rest of a report shown only in part is: its saved file, or part of it there. Without a file, either only the notice's copy was cut, so the agent
 * can still read the retained report, or only the start of the report was kept.
 */
const reportCutNote = (run: SubagentCompletionNotification): string | undefined => {
  const archive = run.reportArchive;
  if (archive?.complete === true) return "The rest of this report is in its saved file";
  // A partly saved report is a warning instead.
  if (archive !== undefined) return undefined;
  return run.finalTextTruncation === undefined
    ? "Shown up to its display limit; your agent can read the rest with agent_read"
    : "Only the start of this report was kept";
};

const noticeFacts = (parts: readonly (string | undefined)[]) =>
  Arr.map(Arr.filter(parts, isTextFragment).slice(0, Notices.MAX_NOTICE_FACTS), Notices.noticeFact);

/**
 * Each finished run as a completion notice shows it to the user. The runs' words share one display budget, so the details stay bounded however many runs the
 * notice batches.
 */
export const completionNoticeRuns = (runs: ReadonlyArray<SubagentCompletionNotification>): ReadonlyArray<Notices.NoticeRun> => {
  const shown = runs.slice(0, Notices.MAX_NOTICE_RUNS);
  const budget = Math.floor(Notices.MAX_NOTICE_TOTAL_TEXT_CHARS / Math.max(1, shown.length));
  return Arr.map(shown, (run) => {
    // The user's failure and warning copies omit agent procedures.
    const error = run.userError ?? run.error;
    const warning = run.userWarning ?? run.warning;
    const words = Notices.noticeText(redacted(run.outcome === "failed" ? error : run.finalText, budget), budget);
    // A failure's words are its issue's detail, and its file is a fact; only a report gets a note.
    const reportCut = run.outcome === "completed" && (words?.cut === true || run.finalTextTruncation !== undefined);
    const notes = noticeFacts([
      reportCut ? reportCutNote(run) : undefined,
      run.workspaceId && run.outcome === "completed" ? workspaceNote(run.workspaceOutcome) : undefined,
    ]);
    const warnings = noticeFacts([
      reportPartlySaved(run) ? "Report too long to save in full; its saved file holds part of it" : undefined,
      Str.trim(warning ?? "") !== Str.trim(error ?? "") ? Str.trim(redacted(warning, Notices.MAX_NOTICE_FACT_CHARS) ?? "") : undefined,
    ]);
    const facts = completionFacts(run);
    return {
      id: run.id,
      name: Notices.noticeName(run.name),
      outcome: run.outcome,
      ...(words && { text: words.text }),
      ...(reportCut && { textCut: true }),
      ...(warnings.length > 0 && { warnings }),
      ...(notes.length > 0 && { notes }),
      ...(facts.length > 0 && { facts }),
    };
  });
};
