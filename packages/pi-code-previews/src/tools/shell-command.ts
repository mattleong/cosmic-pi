import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { findOrUndefined } from "pi-cosmic-core/array";

export function getFirstShellCommandName(command: string): string | undefined {
  const words = getLeadingShellWords(command);
  const commandWord = findOrUndefined(words, (word) => !isShellAssignment(word));
  return commandWord === undefined ? undefined : Str.split(commandWord, "/").pop();
}

export function normalizeShellCommandWhitespace(command: string): string {
  return Fn.pipe(command, Str.replace(/\\\n/g, " "), Str.replace(/\s+/g, " "), Str.trim);
}

/**
 * Keep the invoked tool visible when workspace selection alone would fill a compact heading. Only shorten a single plain invocation; never pick a command out
 * of a pipeline or script.
 */
export function shellCommandAlternatives(command: string) {
  if (command.length > 4096 || !/^[\w./@:= -]+$/u.test(command)) return {};
  const simple = Fn.pipe(command, Str.trim, Str.replace(/ +/gu, " "));
  const workspace = /^(?:pnpm (?:(?:--filter|-F|--dir|-C)[= ][\w./@-]+ )+|npm (?:(?:--workspace|-w)[= ][\w./@-]+ )+|yarn workspace [\w./@-]+ )/u.exec(simple);
  if (!workspace) return {};
  const invocation = Fn.pipe(simple, Str.slice(workspace[0].length), Str.replace(/^exec /u, ""));
  if (!/^[\w@./]/u.test(invocation)) return {};
  const prefix = Fn.pipe(workspace[0], Str.replace(/ .*/u, " … "));
  const subjectAlternatives = [prefix + invocation];
  const action = /^[^ ]+(?: \w[\w:-]*(?= |$))?/u.exec(invocation)?.[0];
  if (action && action !== invocation) subjectAlternatives.push(`${prefix}${action} …`);
  return { subjectAlternatives };
}

type ShellScan = Readonly<{ text: string; end: number }>;

function getLeadingShellWords(command: string): string[] {
  const words: string[] = [];
  let index = skipShellWhitespace(command, 0);
  while (index < command.length && !isShellOperator(command[index] ?? "")) {
    const word = readShellWord(command, index);
    if (word.text) words.push(word.text);
    if (words.length >= 8) break;
    index = skipShellWhitespace(command, word.end);
  }
  return words;
}

function skipShellWhitespace(command: string, start: number): number {
  let index = start;
  while (index < command.length && /\s/.test(command[index] ?? "")) index++;
  return index;
}

function readShellWord(command: string, start: number): ShellScan {
  let text = "";
  let index = start;
  while (index < command.length) {
    const char = command[index] ?? "";
    if (/\s/.test(char) || isShellOperator(char)) break;
    const part = readShellWordPart(command, index);
    text += part.text;
    index = part.end;
  }
  return { text, end: index };
}

function readShellWordPart(command: string, index: number): ShellScan {
  const char = command[index] ?? "";
  if (char === "'" || char === '"') return readShellQuoted(command, index + 1, char);
  if (char === "\\") return { text: command[index + 1] ?? "", end: Math.min(index + 2, command.length) };
  return { text: char, end: index + 1 };
}

function readShellQuoted(command: string, start: number, quote: string): ShellScan {
  let text = "";
  let index = start;
  while (index < command.length && (command[index] ?? "") !== quote) {
    if (quote === '"' && (command[index] ?? "") === "\\") index++;
    if (index < command.length) {
      text += command[index] ?? "";
      index++;
    }
  }
  return { text, end: index < command.length ? index + 1 : index };
}

function isShellAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(word);
}

function isShellOperator(char: string): boolean {
  return Fn.pipe("|&;()<>{}", Str.includes(char));
}
