import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { countLabel } from "pi-cosmic-core/display";
import { notifyAtHostBoundary as notify } from "pi-cosmic-core/host-session";
import { registerExtensionCommand } from "pi-cosmic-core/host-command";
import { wrapNoticeText } from "pi-cosmic-ui/boundary/host-settings-command";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import {
  distinctSessionLabels,
  SESSION_STATE_GLYPHS,
  SESSION_STATE_LABELS,
  shortDisplayDirectory,
} from "./identity.ts";
import type { ListedSession, SessionListContract } from "./tools/contract.ts";

export const INTERCOM_COMMAND = "intercom";
const DESCRIPTION = "Message your other live Pi sessions";
const UNAVAILABLE = "Intercom isn't running in this session";

export interface IntercomCommandHost {
  /** Whether this session is registered and reachable. */
  readonly isActive: () => boolean;
  readonly captureAuthority: () => () => boolean;
  readonly list: (signal?: AbortSignal) => Promise<SessionListContract>;
  readonly receiving: () => boolean;
  readonly setReceiving: (receiving: boolean) => void;
}

// Notifications wrap at the terminal edge without a hanging indent, so each line stays short
// enough for a narrow pane: an indented status glyph, label, and state, as session_list shows
// them, a named session's `~` directory on its own line beneath, its middle elided when long, and
// a two-line hint.
const listedLines = (session: ListedSession, label: string): ReadonlyArray<string> => {
  const directory = shortDisplayDirectory(session.cwd);
  const named = session.name !== undefined && Str.isNonEmpty(Str.trim(session.name));
  return [
    Arr.join(
      [
        `  ${SESSION_STATE_GLYPHS[session.state]} ${label}`,
        SESSION_STATE_LABELS[session.state],
        ...(session.duplicate ? ["duplicate id"] : []),
      ],
      " · ",
    ),
    ...(named && directory !== "" ? [`    ${directory}`] : []),
  ];
};

// A notice can't know its width, so a long session name ends at a word boundary in its list.
const NOTICE_LABEL_CHARS = 40;

const howToMessage = (target: string): ReadonlyArray<string> => [
  "To message one, ask your agent, for example:",
  wrapNoticeText(`  "Ask ${target} to run its tests"`),
];

// Pick from the labels shown, including any suffix needed to tell names apart. Never suggest
// a session that didn't answer or one whose id would make a send ambiguous.
const messageHint = (
  sessions: ReadonlyArray<ListedSession>,
  labels: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const candidates = Arr.filterMap(sessions, (session, index) =>
    !session.duplicate && (session.state === "idle" || session.state === "busy")
      ? Result.succeed(labels[index] ?? "")
      : Result.failVoid,
  );
  if (candidates.length === 0) return [];
  const shortest = Arr.reduce(candidates, undefined, (best: string | undefined, label) => {
    if (label === "" || Fn.pipe(label, Str.includes("…"))) return best;
    return best === undefined || label.length < best.length ? label : best;
  });
  if (shortest !== undefined) return howToMessage(`the ${shortest} session`);
  // A name the list cuts isn't one the user can type.
  return howToMessage(
    sessions.length === 1 ? "the session listed above" : "an idle or busy session with a unique id",
  );
};

export const listReport = (result: SessionListContract): string => {
  const total = result.sessions.length + result.omitted;
  if (total === 0) return "No other live Pi sessions";
  const labels = distinctSessionLabels(result.sessions, NOTICE_LABEL_CHARS);
  return Arr.join(
    [
      countLabel(total, "other live session"),
      ...Arr.flatMap(result.sessions, (session, index) =>
        listedLines(session, labels[index] ?? ""),
      ),
      ...(result.omitted > 0 ? [`  and ${result.omitted} more`] : []),
      ...messageHint(result.sessions, labels),
    ],
    "\n",
  );
};

const receivingReport = (receiving: boolean): string =>
  receiving
    ? "Other sessions can message this session"
    : "Messages from other sessions are turned off for this session";

const RECEIVE_CHOICES = ["on", "off"] as const;

// Help has no list to point at, so its example names a sample session.
const HOW_TO_MESSAGE = howToMessage("the web session");

/** `/intercom list` and `/intercom receive [on|off]`; receiving resets to on with each session. */
export function registerIntercomCommand(pi: ExtensionAPI, host: IntercomCommandHost): void {
  registerExtensionCommand(pi, {
    name: INTERCOM_COMMAND,
    description: DESCRIPTION,
    overviewNotes: HOW_TO_MESSAGE,
    subcommands: [
      {
        name: "list",
        description: "List live sessions",
        handler: (_args, ctx) => {
          const signal = ctx.signal;
          if (signal?.aborted) return;
          if (!host.isActive()) return notify(ctx, UNAVAILABLE, "warning");
          const isCurrent = host.captureAuthority();
          const report = (result?: SessionListContract) => {
            if (signal?.aborted || !isCurrent()) return;
            if (result) notify(ctx, listReport(result), "info");
            else notify(ctx, "Couldn't list your other sessions", "warning");
          };
          return host.list(signal).then(report, () => report());
        },
      },
      {
        name: "receive",
        arguments: "[on|off]",
        description: "Messages on or off",
        complete: (prefix) =>
          Arr.flatMap(RECEIVE_CHOICES, (choice) =>
            Fn.pipe(choice, Str.startsWith(Str.trim(prefix)))
              ? [{ value: choice, label: choice }]
              : [],
          ),
        handler: (args, ctx) => {
          if (!host.isActive()) return notify(ctx, UNAVAILABLE, "warning");
          const choice = Str.trim(args);
          if (choice === "") return notify(ctx, receivingReport(host.receiving()), "info");
          if (choice !== "on" && choice !== "off")
            return notify(ctx, "Usage: /intercom receive [on|off]", "warning");
          host.setReceiving(choice === "on");
          return notify(ctx, receivingReport(choice === "on"), "info");
        },
      },
    ],
  });
}
