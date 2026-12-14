import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { bundledThemes, bundledThemesInfo, type BundledTheme } from "shiki/themes";
import type { ShikiHighlighter } from "../boundary/shiki";
import { codePreviewPerformanceConfig, codePreviewSettings } from "pi-tool-presentation/settings";
import { renderingHistory, expandPreviewTabs, hashString, escapeLineControlChars, replaceSgrSequences } from "pi-tool-presentation/rendering";
import { escapeControlChars } from "pi-tool-presentation";
import { isShikiLanguage, normalizePreviewLanguageAlias } from "./language";
import { requestSyntaxInitialize, requestSyntaxLanguage, syntaxProjection, type ShikiStatus } from "./projection";

type RenderCacheEntry = { readonly source: string; readonly value: string[]; readonly size: number };
type RenderCache = { readonly highlighter: ShikiHighlighter; readonly theme: string; readonly entries: Map<string, RenderCacheEntry>; chars: number };
let cache: RenderCache | undefined;

export function discardShikiRenderCache(highlighter: ShikiHighlighter): void {
  if (cache?.highlighter === highlighter) cache = undefined;
}

export function renderHighlightedText(text: string, lang: string | undefined, theme: Theme, invalidate?: () => void): string[] {
  return renderWithShiki(expandPreviewTabs(text), lang, invalidate) ?? plainHighlightedText(text, theme);
}

function rememberRender(owner: RenderCache, key: string, source: string, value: string[]) {
  // A synchronous invalidation can retire this cache during tokenization.
  if (cache !== owner) return;
  const size = Arr.reduce(value, 0, (total, line) => total + line.length);
  const { entries } = owner;
  entries.set(key, { source, value, size });
  owner.chars += size;
  const { cacheLimit, cacheCharLimit } = codePreviewPerformanceConfig;
  for (const [oldest, entry] of entries) {
    if (entries.size <= cacheLimit && owner.chars <= cacheCharLimit) break;
    entries.delete(oldest);
    owner.chars -= entry.size;
  }
}

function isShikiTheme(theme: string): theme is BundledTheme {
  return Object.hasOwn(bundledThemes, theme);
}

export function renderWithShiki(code: string, lang: string | undefined, invalidate?: () => void): string[] | undefined {
  if (!lang || renderingHistory() || !codePreviewSettings.syntaxHighlighting || shouldSkipHighlight(code)) return undefined;
  const theme = codePreviewSettings.shikiTheme;
  const snapshot = syntaxProjection();
  if (!snapshot?.highlighter || snapshot.theme !== theme) {
    if (!snapshot?.failedThemes.includes(theme)) requestSyntaxInitialize(theme, invalidate);
    return undefined;
  }
  const { highlighter } = snapshot;
  const language = normalizePreviewLanguageAlias(lang);
  if (snapshot.failedLanguages.includes(language)) return undefined;
  if (cache?.highlighter !== highlighter || cache.theme !== theme) cache = { highlighter, theme, entries: new Map(), chars: 0 };
  const owner = cache;
  const key = `${theme}\0${language}\0${code.length}\0${hashString(code)}`;
  const hit = owner.entries.get(key);
  if (hit?.source === code) {
    owner.entries.delete(key);
    owner.entries.set(key, hit);
    return hit.value;
  }
  if (!snapshot.loadedLanguages.includes(language)) requestSyntaxLanguage(language, invalidate);
  if (!isShikiLanguage(language) || !isShikiTheme(theme)) return undefined;
  try {
    const tokens = highlighter.codeToTokensBase(code, { lang: language, theme });
    const rendered = Arr.map(tokens, (line) => normalizeContrast(Arr.join(Arr.map(line, ansiFromToken), ""), theme));
    rememberRender(owner, key, code, rendered);
    return rendered;
  } catch {
    return undefined;
  }
}

// Before the highlighter starts, health still reports the configured limits rather than zeros.
export function getShikiStatus(): ShikiStatus {
  const snapshot = syntaxProjection();
  const { cacheLimit, maxHighlightChars } = codePreviewPerformanceConfig;
  const owned = cache && cache.highlighter === snapshot?.highlighter && cache.theme === snapshot.theme;
  return {
    ...(snapshot?.status ?? { initialized: false, loadedLanguages: 0, pendingLanguages: 0, statusVersion: 0 }),
    cacheSize: owned && cache ? cache.entries.size : 0,
    cacheLimit,
    maxHighlightChars,
  };
}

export function shouldSkipHighlight(text: string): boolean {
  return text.length > codePreviewPerformanceConfig.maxHighlightChars;
}

const themeTypes = new Map(Arr.map(bundledThemesInfo, (theme) => [theme.id, theme.type]));
export function isLightShikiTheme(theme: string): boolean {
  return themeTypes.get(theme) === "light";
}
function normalizeContrast(ansi: string, theme: string): string {
  if (isLightShikiTheme(theme)) return ansi;
  return replaceSgrSequences(ansi, (sequence, parameters) => (isLowContrastFg(parameters) ? "\x1b[38;2;139;148;158m" : sequence));
}
const LOW_CONTRAST_BASIC_FG = new Set(["30", "90", "38;5;0", "38;5;8"]);
function isLowContrastFg(parameters: string): boolean {
  if (LOW_CONTRAST_BASIC_FG.has(parameters)) return true;
  if (!Fn.pipe(parameters, Str.startsWith("38;2;"))) return false;
  const [, , red = Number.NaN, green = Number.NaN, blue = Number.NaN] = Arr.map(Str.split(parameters, ";"), Number);
  return Arr.every([red, green, blue], Number.isFinite) && 0.2126 * red + 0.7152 * green + 0.0722 * blue < 72;
}
const FONT_STYLES = [
  [2, "\x1b[1m", "\x1b[22m"],
  [1, "\x1b[3m", "\x1b[23m"],
  [4, "\x1b[4m", "\x1b[24m"],
] as const;
function ansiFromToken(token: { content: string; color?: string; fontStyle?: number }): string {
  let open = token.color ? ansiFg(token.color) : "";
  let close = token.color ? "\x1b[39m" : "";
  const fontStyle = token.fontStyle ?? 0;
  for (const [flag, styleOpen, styleClose] of FONT_STYLES) {
    if (!(fontStyle & flag)) continue;
    open += styleOpen;
    close = styleClose + close;
  }
  return open + escapeControlChars(token.content) + close;
}
function ansiFg(hex: string): string {
  const value = Number.parseInt(Fn.pipe(hex, Str.replace(/^#/, ""), Str.slice(0, 6)), 16);
  return Number.isFinite(value) ? `\x1b[38;2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}m` : "";
}

function plainHighlightedText(text: string, theme: Theme): string[] {
  return Arr.map(Str.split(expandPreviewTabs(text), "\n"), (line) => theme.fg("toolOutput", escapeLineControlChars(line)));
}
