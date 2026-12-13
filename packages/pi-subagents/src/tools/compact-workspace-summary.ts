import { compactIssueSeverity } from "pi-tool-presentation";
import type { CompactIssue, CompactSummary } from "pi-tool-presentation";
import * as Fn from "effect/Function";
import { joinFacts } from "./text-fragments.ts";
import { countLabel } from "pi-cosmic-core/display";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { WorkspaceToolDetailsSchema, type WorkspaceToolDetails } from "./details-schema.ts";

/** Where a review page sits, widest first; every alternative says whether more is left to read. */
function reviewPositions(details: WorkspaceToolDetails): string[] {
  const first = (details.offset ?? 0) === 0;
  if (details.nextOffset === undefined) return first ? ["whole review"] : ["last review page", "last page"];
  const position = first ? "first" : "next";
  return [`${position} review page, more to read`, `${position} page, more to read`, "more to read"];
}

const TESTING_LABELS = { "parent-tested": "tested", untested: "untested" } as const;

const TESTING_STEPS = {
  "parent-tested": ["Applied the tested preparation", "The combined tree was prepared and tested before it was applied."],
  untested: ["The change wasn't tested", "It was prepared and applied in one step, without running tests."],
} as const;

/** A receipt's widest counter is also its preview line, even for historical details that can't provide enough evidence for a full compact summary. */
function workspaceCounters(details: WorkspaceToolDetails): string[] {
  switch (details.operation) {
    case "list": {
      const { workspaceCount, listedCount, unavailableCount = 0, adoptableCount = 0 } = details;
      if (workspaceCount === undefined || listedCount === undefined) return [];
      if (!workspaceCount) return ["No worktrees"];
      const listed = listedCount < workspaceCount ? `${listedCount} of ${countLabel(workspaceCount, "worktree")}` : countLabel(listedCount, "worktree");
      return [joinFacts(listed, unavailableCount > 0 && `${unavailableCount} unreadable`, adoptableCount > 0 && `${adoptableCount} adoptable`)];
    }
    case "review":
      return reviewPositions(details);
    case "prepare":
      return ["ready to test"];
    case "apply": {
      if (details.testing === undefined || details.changedPathCount === undefined) return [];
      const tested = TESTING_LABELS[details.testing];
      return [`${countLabel(details.changedPathCount, "file")} applied · ${tested}`, tested];
    }
    case "revise": {
      const requested = "revision requested";
      if (!details.rebased) return [requested];
      const conflicts = details.conflictCount ?? 0;
      // The warning always states the conflict count, even at the narrowest width.
      return conflicts
        ? [`rebased with ${countLabel(conflicts, "conflict")} · ${requested}`, `rebased · ${requested}`, requested]
        : [`rebased · ${requested}`, requested];
    }
    case "discard":
      return ["discarded"];
  }
  return Fn.absurd(details.operation);
}

export const workspaceReceiptLine = (details: WorkspaceToolDetails): string | undefined => workspaceCounters(details)[0];

/** Additional relationships required to present a successfully decoded receipt. */
function validReceipt(details: WorkspaceToolDetails): boolean {
  const { operation, workspaceId, revisionId, preparationId, testing, changedPathCount } = details;
  const { workspaceCount, listedCount, adoptableCount, unavailableCount } = details;
  const { offset, totalChars, nextOffset } = details;
  if (workspaceCount !== undefined && listedCount !== undefined && listedCount > workspaceCount) return false;
  if (adoptableCount !== undefined && (workspaceCount === undefined || adoptableCount > workspaceCount)) return false;
  if (unavailableCount !== undefined && (operation !== "list" || workspaceCount === undefined || unavailableCount > workspaceCount)) return false;
  if (nextOffset !== undefined && nextOffset <= (offset ?? 0)) return false;

  if (operation === "list") return true;
  if (!workspaceId) return false;
  if (operation === "discard" || operation === "revise") return true;
  if (!revisionId) return false;
  if (operation === "review") return offset !== undefined && totalChars !== undefined && (nextOffset ?? offset) <= totalChars;
  return preparationId !== undefined && (operation === "prepare" || (changedPathCount !== undefined && testing !== undefined));
}

function operationIssues(details: WorkspaceToolDetails): CompactIssue[] {
  const issues: CompactIssue[] = [];
  const info = (code: string, message: string, detail: string) => issues.push({ severity: "info", code, message, detail });
  const warnings = () => {
    for (const warning of details.warnings ?? []) issues.push({ severity: "warning", ...warning });
  };
  switch (details.operation) {
    case "list": {
      if ((details.unavailableCount ?? 0) > 0)
        issues.push({
          severity: "warning",
          code: "workspace-records-unavailable",
          message: "Some worktree records are unreadable; ownership and cleanup are unknown",
          detail:
            "Incomplete worktree metadata: some recovery records are missing, invalid, or unreadable. Their ownership, source identity, and cleanup are unknown; manual recovery is required.",
        });
      const adoptable = details.adoptableCount ?? 0;
      if (adoptable > 0)
        info(
          "orphans-adoptable",
          adoptable === 1 ? "A worktree from an ended session can be adopted" : `${adoptable} worktrees from ended sessions can be adopted`,
          "They belong to sessions that have ended; this session can take one over or discard it.",
        );

      break;
    }
    case "review":
      if (details.nextOffset !== undefined)
        info(
          "read-revision",
          "More review pages to read",
          `This page ends at character ${details.nextOffset}${details.totalChars === undefined ? "" : ` of ${details.totalChars}`}.`,
        );
      break;
    case "prepare":
      info("test-preparation", "Prepared a combined tree for testing", "It combines the proposal with the current edits.");
      warnings();
      break;
    case "revise": {
      info("await-successor", "The writer is revising its proposal", "A new run makes the next revision; earlier reviews and preparations no longer apply.");
      const conflicts = details.conflictCount ?? 0;
      if (details.rebased && conflicts > 0)
        issues.push({
          severity: "warning",
          code: "rebase-conflicts",
          message:
            conflicts === 1 ? "One file has merge conflicts for the writer to resolve" : `${conflicts} files have merge conflicts for the writer to resolve`,
          detail:
            "The rebase rebuilt the writer's tree from current parent files and reapplied its changes; these files kept conflict markers. The writer was asked to resolve them first.",
        });
      break;
    }
    case "apply":
      if (details.testing) {
        warnings();
        const [message, detail] = TESTING_STEPS[details.testing];
        info(`applied-${details.testing}`, message, detail);
      }
      break;
    case "discard":
      break;
  }
  return issues;
}

export const decodeWorkspaceToolDetails = decodeUnknownOrUndefined(WorkspaceToolDetailsSchema);

export function compactWorkspaceSummary(result: { readonly details?: unknown }, operation: string): CompactSummary | undefined {
  const details = decodeWorkspaceToolDetails(result.details);
  if (details?.operation !== operation || !validReceipt(details)) return undefined;
  const counters = workspaceCounters(details);
  const issues = operationIssues(details);
  return {
    action: operation === "list" ? "inspect" : operation,
    subject: details.writerName ?? "",
    counters,
    metadata: details.operation === "list" && counters.length === 0 ? ["worktree metadata"] : [],
    issues,
    // Listing and reviewing only look, so they are neutral unless they raise a problem.
    outcome: compactIssueSeverity(issues) ?? (details.operation === "list" || details.operation === "review" ? "returned" : "success"),
  };
}
