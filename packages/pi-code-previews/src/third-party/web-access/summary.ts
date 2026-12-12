import * as Str from "effect/String";
import { countLabel, formatCount } from "pi-cosmic-core/display";
import { failureMessage } from "pi-cosmic-core/message-text";
import { sanitizeDiagnosticContent } from "pi-cosmic-core/security";
import { errorIssue, warningIssue, infoIssue, type CompactIssue } from "../../tools/compact-issues";
import type { CompactSummaryProvider } from "../../tools/compact-summary";
import { webAccessArgumentReference, webAccessEvidence, webAccessSubject, type WebAccessDetails } from "./evidence";
import type { WebAccessTool } from "./identity";
import { hostContainer } from "../../shared/untrusted-value";

function storedContentCounters(details: WebAccessDetails): string[] | undefined {
  const { matchCount, returnedMatches, returnedChars, contentLength } = details;
  if (matchCount !== undefined && returnedMatches !== undefined) return [`${formatCount(returnedMatches)}/${countLabel(matchCount, "match", "matches")}`];
  if (returnedChars !== undefined && contentLength !== undefined) return [countLabel(returnedChars, "character")];
  return undefined;
}

const COUNTERS = {
  web_search: ({ queryCount, successfulQueries, totalResults }) =>
    queryCount !== undefined && successfulQueries !== undefined && totalResults !== undefined
      ? [countLabel(totalResults, "source"), countLabel(queryCount, "query", "queries")]
      : undefined,
  fetch_content: ({ urlCount, successful }) =>
    urlCount !== undefined && successful !== undefined ? [`${successful}/${urlCount} URLs`, countLabel(successful, "URL")] : undefined,
  source_check: ({ sourceCount, passageCount, searchCount }) =>
    sourceCount !== undefined && passageCount !== undefined && searchCount !== undefined
      ? [`${countLabel(sourceCount, "source")} · ${countLabel(passageCount, "passage")}`, countLabel(sourceCount, "source")]
      : undefined,
  get_search_content: storedContentCounters,
  web_enable: ({ enabled }) => (enabled ? [countLabel(enabled.length, "tool")] : undefined),
} satisfies Record<WebAccessTool, (details: WebAccessDetails) => string[] | undefined>;

export function webAccessSummary(name: WebAccessTool): CompactSummaryProvider {
  return ({ phase, args: rawArgs, result }) => {
    const args = hostContainer(rawArgs);
    const heading = { subject: webAccessSubject(name, args), showTiming: true as const };
    if (!result) return phase === "settled" ? undefined : heading;
    const evidence = webAccessEvidence(name, hostContainer(result.details));
    if (!evidence) return undefined;
    const { details, researchErrors } = evidence;
    const error = details.error && Str.trim(details.error);
    const issues: CompactIssue[] = [];
    if (error && !details.cancelled) {
      const reason = failureMessage(error, "The web tool reported an error");
      issues.push(errorIssue("web-error", reason, sanitizeDiagnosticContent(error)));
    }
    if (details.browserOpenError && Str.trim(details.browserOpenError)) {
      const reason = "The search curator couldn't open automatically";
      issues.push(warningIssue("web-browser", reason, sanitizeDiagnosticContent(details.browserOpenError)));
    }

    const failed = (code: string, count: number, noun: string, plural?: string) => {
      if (count > 0) issues.push(warningIssue(code, `${countLabel(count, noun, plural)} failed`));
    };
    const { queryCount, successfulQueries, urlCount, successful } = details;
    if (queryCount !== undefined && successfulQueries !== undefined) failed("web-query-failures", queryCount - successfulQueries, "query", "queries");
    if (urlCount !== undefined && successful !== undefined) failed("web-fetch-failures", urlCount - successful, "URL");
    failed("web-research-failures", researchErrors, "source-check operation");
    failed("web-unavailable", details.unavailable?.length ?? 0, "web capability", "web capabilities");
    failed("web-missing", details.missing?.length ?? 0, "web tool");

    if (details.truncated) {
      const reference =
        Str.trim(details.responseId ?? "") || Str.trim(details.searchId ?? "") || (name === "get_search_content" ? webAccessArgumentReference(args) : "");
      if (reference) {
        const recovery = `Stored content reference: ${sanitizeDiagnosticContent(reference)}`;
        issues.push(infoIssue("web-shortened", "The output is a bounded excerpt", recovery));
      } else issues.push(warningIssue("web-shortened", "The output was shortened without a recovery reference"));
    }
    if (phase !== "settled") return { ...heading, issues };
    if (details.cancelled) return { ...heading, outcome: "cancelled", issues };
    if (error) return { ...heading, outcome: "error", issues };
    const counters = COUNTERS[name](details);
    if (!counters) return undefined;
    return { ...heading, counters, outcome: "returned", issues };
  };
}
