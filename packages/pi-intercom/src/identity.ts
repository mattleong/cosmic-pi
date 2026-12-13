import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { endElide } from "pi-tool-presentation";
import { clipText } from "pi-cosmic-core/display";
import { nodeDisplayHomeDirectory } from "pi-cosmic-core/platform/node-builtins";
import { abbreviateHomePath } from "pi-cosmic-core/platform/paths";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { SUITE_STATUS_GLYPHS } from "pi-cosmic-ui/manager";
import type { ListedSession, SessionView } from "./tools/contract.ts";

/**
 * A safety cap on a session name or directory as a subject, far past what a row shows: subjects pass whole, and each row cuts its own at a word boundary or
 * wraps it.
 */
const MAX_SUBJECT_CHARS = 120;
/** Characters of a session id a short id starts with; colliding labels lengthen it. */
const SHORT_ID_CHARS = 4;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Idle is done with its turn; busy was working when listed. An unavailable or silent session couldn't confirm its state, while an unreachable one failed. */
const { succeeded, neutral, uncertain, failed } = SUITE_STATUS_GLYPHS;
export const SESSION_STATES = {
  idle: { label: "idle", glyph: succeeded, text: "muted", color: "success" },
  busy: { label: "busy", glyph: neutral, text: "accent", color: "accent" },
  unavailable: { label: "unavailable", glyph: uncertain, text: "warning", color: "warning" },
  unresponsive: { label: "not answering", glyph: uncertain, text: "warning", color: "warning" },
  unreachable: { label: "unreachable", glyph: failed, text: "warning", color: "error" },
} as const satisfies Record<ListedSession["state"], Record<"label" | "glyph" | "text" | "color", string>>;

/** The last component of a working directory, such as `web` for `/Users/me/web`. */
const directoryName = (cwd: string): string => {
  const clean = sanitizeTerminalLine(cwd);
  if (clean === "") return "";
  return Arr.lastNonEmpty(Fn.pipe(clean, Str.replaceAll(/\/+$/gu, ""), Str.split("/"))) || "/";
};

/** A working directory as people read it, with the home directory shortened to `~`: `~/web`. */
export const displayDirectory = (cwd: string): string => abbreviateHomePath(sanitizeTerminalLine(cwd), nodeDisplayHomeDirectory());

/** Longest directory a short line shows before its middle components elide. */
const MAX_DIRECTORY_CHARS = 40;

/**
 * A directory for a short line: {@link displayDirectory}'s form, with middle components elided when it is long, `~/…/platform/web-frontend`, so it keeps its
 * root and the components that name it.
 */
export const shortDisplayDirectory = (cwd: string): string => {
  const directory = displayDirectory(cwd);
  if (directory.length <= MAX_DIRECTORY_CHARS) return directory;
  const [root, ...rest] = Str.split(directory, "/");
  const components = Arr.filter(rest, Str.isNonEmpty);
  let kept = Arr.empty<string>();
  for (const component of Arr.reverse(components)) {
    const candidate = [component, ...kept];
    if (kept.length > 0 && `${root}/…/${Arr.join(candidate, "/")}`.length > MAX_DIRECTORY_CHARS) break;
    kept = candidate;
  }
  return kept.length === components.length ? directory : `${root}/…/${clipText(Arr.join(kept, "/"), MAX_DIRECTORY_CHARS)}`;
};

const idCharacters = (sessionId: string): string => Fn.pipe(sanitizeTerminalLine(sessionId), Str.replaceAll(/[^0-9A-Za-z]/gu, ""));

const idSuffix = (characters: string, length: number): string => `#${Fn.pipe(characters, Str.slice(Math.max(0, characters.length - length)))}`;

/** The end of a session id, where UUIDv7's random bits make ids differ: `#9038`. */
export const shortSessionId = (sessionId: string, length = SHORT_ID_CHARS): string => idSuffix(idCharacters(sessionId), length);

/** How a heading names a session: its name, else its directory, else a short id. */
export const sessionSubject = (session: SessionView): string => {
  const name = sanitizeTerminalLine(session.name ?? "") || directoryName(session.cwd);
  return name ? endElide(name, MAX_SUBJECT_CHARS) : shortSessionId(session.sessionId);
};

/** A session's whole name when it is longer than {@link sessionSubject}'s safety cap, so expansion still shows it; any shorter name reaches the heading whole. */
export const overlongSessionName = (session: { readonly name?: string | undefined }): string | undefined => {
  const name = sanitizeTerminalLine(session.name ?? "");
  return endElide(name, MAX_SUBJECT_CHARS) === name ? undefined : name;
};

/** How a heading names an addressee before a session answers: full ids shorten to `#9038`. */
export const addresseeSubject = (to: string | undefined): string => {
  const target = sanitizeTerminalLine(to ?? "");
  return SESSION_ID_PATTERN.test(target) ? `session ${shortSessionId(target)}` : endElide(target, MAX_SUBJECT_CHARS);
};

/** The most sessions {@link SessionNames} remembers; the oldest is forgotten first. */
const MAX_REMEMBERED_SESSIONS = 256;

/**
 * Sessions this runtime's tools have already seen, so a call can name its addressee while it runs instead of showing its id. Results feed it; renderers only
 * read it.
 */
export interface SessionNames {
  readonly remember: (sessions: ReadonlyArray<SessionView>) => void;
  readonly lookup: (sessionId: string) => SessionView | undefined;
}

export const sessionNameCache = (): SessionNames => {
  const known = new Map<string, SessionView>();
  return {
    remember: (sessions) => {
      for (const session of sessions) {
        known.delete(session.sessionId);
        known.set(session.sessionId, session);
      }
      for (const id of known.keys()) {
        if (known.size <= MAX_REMEMBERED_SESSIONS) break;
        known.delete(id);
      }
    },
    lookup: (sessionId) => known.get(sessionId),
  };
};

/** How a heading names an addressee before a result does: by name when it is known. */
export const knownAddresseeSubject = (to: string | undefined, names: SessionNames | undefined): string => {
  const known = to === undefined ? undefined : names?.lookup(to);
  return known === undefined ? addresseeSubject(to) : sessionSubject(known);
};

// Duplicate ids share a suffix: no extra characters can distinguish them.
const uniqueSuffixLength = (groupIds: ReadonlyArray<string>): number => {
  const ids = [...new Set(groupIds)];
  const longest = Math.max(SHORT_ID_CHARS, ...Arr.map(ids, (id) => id.length));
  for (let length = SHORT_ID_CHARS; length < longest; length++) if (new Set(Arr.map(ids, Str.slice(-length))).size === ids.length) return length;
  return longest;
};

/**
 * Labels for sessions listed together: each one's {@link sessionSubject}, cut at a word boundary to `subjectWidth` when given, with a short id appended only
 * where two subjects match, long enough to tell those sessions apart.
 */
export const distinctSessionLabels = (sessions: ReadonlyArray<SessionView>, subjectWidth?: number): ReadonlyArray<string> => {
  const entries = Arr.map(sessions, (session) => ({
    id: idCharacters(session.sessionId),
    subject: subjectWidth === undefined ? sessionSubject(session) : endElide(sessionSubject(session), subjectWidth),
  }));
  const groups = Arr.groupBy(entries, (entry) => Str.toLowerCase(entry.subject));
  const lengths = Rec.map(groups, (group) => (group.length < 2 ? undefined : uniqueSuffixLength(Arr.map(group, (entry) => entry.id))));
  return Arr.map(entries, ({ id, subject }) => {
    const length = lengths[Str.toLowerCase(subject)];
    return length === undefined ? subject : `${subject} ${idSuffix(id, length)}`;
  });
};
