import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import { findOrUndefined } from "pi-cosmic-core/array";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { listWindowPositionLabel, listWindowStart, stackedListHeight, type ListDetailPane } from "pi-cosmic-ui/manager/list-detail";
import { FRAME_GUTTER, listDetailHeading, paneHeadingText, type ListDetailShell } from "pi-cosmic-ui/manager/list-detail-shell";
import { focusedField, LIST_CURSOR, managerTone } from "pi-cosmic-ui/manager/style";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { managerTable, managerTableNaturalWidth } from "pi-cosmic-ui/manager/table";
import { exitKeyHint, formatKeyIds, framedKeyHintBar, joinKeyHints, keyHint, moveKeyHint, type FramedKeyHints } from "pi-cosmic-ui/manager/key-labels";
import { MAX_PROFILE_CANDIDATES, PROFILE_IDS, type ProfileId, type ProfileCandidate } from "../../profiles/model.ts";
import * as RouteEditor from "../profile-route-editor.ts";
import {
  candidateEffortLabel,
  candidateCells,
  candidateFastMark,
  type ProfileEditorModels,
  candidateModelLabel,
  profileWorkspaceRows,
  type ProfileWorkspaceRow,
} from "./profile-workspace-model.ts";
import type { SearchableSelectPage } from "pi-cosmic-ui/manager/searchable-select";
import { profileWorkspaceKeys } from "./profile-workspace-keys.ts";
import type { DashboardPrompt } from "./profile-dashboard-render.ts";
import { renderTwoPaneFrame, type DashboardPaneSize as ProfileWorkspaceRenderOptions } from "./two-pane-frame.ts";
import { countLabel } from "pi-cosmic-core/display";

export interface ProfileWorkspaceConfirmation {
  readonly title: string;
  readonly detail: string;
  /** The verb Enter performs, such as `Remove`. */
  readonly verb: string;
}
interface ProfileWorkspaceRenderState extends ProfileEditorModels {
  readonly inspection: RouteEditor.ProfileSettingsInspection;
  readonly target: RouteEditor.ProfileWorkspaceTarget;
  /** Pane focus, the profile selection, and the arrangement. */
  readonly shell: ListDetailShell;
  readonly candidateIndex: number;
  readonly fieldIndex: number;
  readonly draft: RouteEditor.ProfileRouteDraft;
  readonly expandedCandidates: ReadonlySet<number>;
  /** Profiles whose session route no set holds, marked `●`. */
  readonly changedProfiles: ReadonlySet<ProfileId>;
  /** Whether `u` can undo the selected profile's changes from this visit. */
  readonly canUndo: boolean;
  /** `?` expanded the hint bar to every key the editor takes. */
  readonly hintsExpanded?: boolean | undefined;
  readonly busy: boolean;
  /** A short choice list, drawn in the fields pane. */
  readonly choices?: Pick<SearchableSelectPage<unknown>, "renderBody" | "keyHints"> | undefined;
  readonly confirmation?: ProfileWorkspaceConfirmation | undefined;
  /** A host's pending decision, such as saving the session as a set, in a band above the border. */
  readonly prompt?: DashboardPrompt | undefined;
}
const selectedProfile = (state: ProfileWorkspaceRenderState): ProfileId => PROFILE_IDS[state.shell.state.selected] ?? PROFILE_IDS[0];
const editorRows = (state: ProfileWorkspaceRenderState, profile: ProfileId) => profileWorkspaceRows(state.draft, profile, state, state.expandedCandidates);
const focusedPane = (state: ProfileWorkspaceRenderState): ListDetailPane => (state.choices ? "detail" : state.shell.state.pane);

const workspaceCandidateSummary = (candidate: ProfileCandidate, profile: ProfileId, width: number, models: ProfileEditorModels, theme: Theme): string => {
  const effort = candidateEffortLabel(profile, candidate);
  const fast = candidateFastMark(candidate, models);
  const metadata = `${theme.fg("muted", effort)}${theme.fg("warning", fast)}`;
  const modelWidth = Math.max(0, width - visibleWidth(metadata) - 3);
  return modelWidth > 0
    ? `${theme.fg(managerTone.value, clipToWidth(fittedModelLabel(candidate, models.parentModel, modelWidth), modelWidth))} · ${metadata}`
    : clipToWidth(metadata, width);
};

/** An inherited model drops its provider before it would clip: `inherit (claude-opus-5-5)`. */
const fittedModelLabel = (candidate: ProfileCandidate, parentModel: string | undefined, width: number): string => {
  const full = candidateModelLabel(candidate, parentModel);
  return visibleWidth(full) <= width ? full : candidateModelLabel(candidate, parentModel, true);
};

// Inherited values are drawn dimmer than pinned ones, so what a profile pins stands out.
const INHERITED_TONE = "dim";

// The model is what the list is for, so it keeps its width before the reasoning label.
const PROFILE_COLUMNS = [
  { minWidth: 10, priority: 5, header: "Profile" },
  { minWidth: 8, priority: 4, header: "Model" },
  { minWidth: 4, priority: 3, header: "Reasoning" },
  { minWidth: 2, priority: 1 },
] as const;
const UNHEADED_PROFILE_COLUMNS = Arr.map(PROFILE_COLUMNS, ({ minWidth, priority }) => ({ minWidth, priority }));

// Give up the fallback column, then headings, before dropping `inherit (…)` around a level.
const LAYOUTS = [
  ["full", PROFILE_COLUMNS],
  ["compact", PROFILE_COLUMNS],
  ["compact", UNHEADED_PROFILE_COLUMNS],
  ["short", PROFILE_COLUMNS],
  ["short", UNHEADED_PROFILE_COLUMNS],
] as const;
const CURSOR_WIDTH = 2;
const MIN_LIST_WIDTH = 32;
const MIN_EDITOR_WIDTH = 48;
const PROFILE_PANE_LINES = PROFILE_IDS.length + 2;

const profileTable = (state: ProfileWorkspaceRenderState, theme: Theme) => {
  const rows = Arr.map(PROFILE_IDS, (profile, index) => {
    const selected = index === state.shell.state.selected;
    const draft = selected ? state.draft : RouteEditor.loadProfileRouteDraft(state.inspection, state.target, profile);
    const first = draft.kind === "invalid" ? undefined : draft.candidates[0];
    const cells = first ? candidateCells(theme, state, profile, first) : undefined;
    const model = cells?.model ?? (draft.kind === "invalid" ? theme.fg("error", "invalid") : theme.fg("muted", "disabled"));
    const count = draft.candidates.length - 1;
    return { profile, selected, cells, model, count };
  });
  const layout = ([fit, columns]: (typeof LAYOUTS)[number], marked = state.changedProfiles.size > 0) => {
    const compact = fit !== "full";
    const data = Arr.map(rows, ({ profile, model, cells, count }) => {
      const fallback = count > 0 ? theme.fg("muted", `+${compact ? count : countLabel(count, "fallback")}`) : "";
      const effort = cells ? (fit === "short" ? cells.short : cells.effort) + cells.fast : "";
      return [profile + (marked ? " ●" : ""), model, compact && fallback ? `${effort} ${fallback}` : effort, compact ? "" : fallback];
    });
    return { columns, data, natural: CURSOR_WIDTH + managerTableNaturalWidth(data, columns) };
  };
  return {
    columns(inner: number) {
      // Always reserve the marker in wide mode so edits don't shift the panes.
      const natural = layout(LAYOUTS[0], true).natural + 2 * FRAME_GUTTER;
      const most = inner - 1 - MIN_EDITOR_WIDTH;
      const listWidth = Math.max(MIN_LIST_WIDTH, Math.min(natural, most, Math.floor(inner * 0.6)));
      return { listWidth, detailWidth: inner - listWidth - 1 };
    },
    list(width: number, height: number) {
      const fitted = Arr.map(LAYOUTS, (entry) => layout(entry));
      const { data, columns } = findOrUndefined(fitted, (entry) => entry.natural <= width) ?? layout(LAYOUTS[4]);
      const table = managerTable(data, columns, width - CURSOR_WIDTH);
      const header = height >= 3 && table.header !== undefined ? [theme.fg("muted", `  ${table.header}`)] : [];
      const window = state.shell.visibleWindow(rows.length, Math.max(1, height - 1 - header.length));
      const focused = focusedPane(state) === "list" && !state.prompt && !state.confirmation;
      const heading = paneHeadingText("Profiles", listWindowPositionLabel(window, rows.length), width);
      const lines = Arr.map(rows, ({ profile, selected }, index) => {
        const label = selected && focused ? focusedField(theme, profile) : theme.fg(managerTone.identity, profile);
        const name = label + (state.changedProfiles.has(profile) ? theme.fg("warning", " ●") : "");
        return `${selected ? LIST_CURSOR : " "} ${table.row([name, ...(data[index]?.slice(1) ?? [])])}`;
      });
      return [listDetailHeading(theme, heading, focused), ...header, ...lines.slice(window.start, window.end)];
    },
  };
};

const fieldValue = (state: ProfileWorkspaceRenderState, theme: Theme, row: ProfileWorkspaceRow): string => {
  if (row.fixed) return theme.fg("muted", row.value);
  if (state.draft.kind === "invalid") return theme.fg("error", row.value);
  if (row.scope !== "candidate") return row.value;
  const candidate = state.draft.candidates[row.candidateIndex];
  if (row.field === "model") return theme.fg(candidate?.model === "parent" ? INHERITED_TONE : managerTone.value, row.value);
  if (row.field === "openaiFastMode" && candidate?.openaiFastMode) return theme.fg("warning", row.value);
  return theme.fg(row.field === "effort" && candidate?.effort === "default" ? INHERITED_TONE : "text", row.value);
};

/**
 * Window around the selected field. Only numbers draw fields; strings are headings or spacers, so the position in the pane heading counts the rows scrolled
 * off, not decoration.
 */
const editorLines = (state: ProfileWorkspaceRenderState, theme: Theme, width: number, height: number) => {
  const profile = selectedProfile(state);
  const rows = editorRows(state, profile);
  const labelWidth = Math.max(0, ...Arr.map(rows, (row) => (row.value ? visibleWidth(row.label) : 0)));
  const focused = focusedPane(state) === "detail" && !state.prompt && !state.confirmation;
  const heading = (index: number) => "  " + theme.fg("muted", theme.bold(RouteEditor.profileRouteOptionLabel(index)));
  const lines: Array<string | number> = [];
  let cursor = 0;
  Arr.forEach(rows, (row, index) => {
    const section = row.candidateIndex;
    if (section !== undefined && section !== rows[index - 1]?.candidateIndex) {
      if (index) lines.push("");
      lines.push(heading(section));
    }
    if (index === state.fieldIndex) cursor = lines.length;
    lines.push(index);
  });

  const limit = Math.max(1, height - 1);
  const window = (size: number) => {
    const start = listWindowStart(lines.length, cursor, size);
    return lines.slice(start, start + size);
  };
  // A window starting within a candidate keeps its heading on top.
  let shown = window(limit);
  if (limit > 1 && Predicate.isNumber(shown[0]) && lines[0] !== shown[0]) {
    const shorter = window(limit - 1);
    const top = shorter[0];
    const section = Predicate.isNumber(top) ? rows[top]?.candidateIndex : undefined;
    if (section !== undefined) shown = [heading(section), ...shorter];
  }
  const fields = Arr.filter(shown, Predicate.isNumber);
  const position = lines.length <= limit ? undefined : listWindowPositionLabel({ start: fields[0] ?? 0, end: (fields.at(-1) ?? -1) + 1 }, rows.length);

  const fieldLine = (line: string | number) => {
    if (Predicate.isString(line)) return line;
    const row = rows[line];
    if (!row) return "";
    const selected = line === state.fieldIndex && state.shell.state.pane === "detail";
    const highlighted = selected && focused && !row.fixed;
    const room = Math.max(0, width - 2);
    const gap = Math.max(0, labelWidth - visibleWidth(row.label)) + 2;
    const candidate = row.field === "model" && row.scope === "candidate" ? state.draft.candidates[row.candidateIndex] : undefined;
    // LIST_CURSOR, a space, the label, and the gap precede the value.
    const value = candidate ? fittedModelLabel(candidate, state.parentModel, room - 2 - visibleWidth(row.label) - gap) : row.value;
    const label = highlighted ? value : fieldValue(state, theme, { ...row, value });
    const suffix = value ? Fn.pipe(" ", Str.repeat(gap)) + label : "";
    const fixed = row.scope === "candidate" && row.fixed ? " · fixed" : "";
    const text = clipToWidth(`${selected ? LIST_CURSOR : " "} ${row.label}${suffix}${fixed}`, room);
    return "  " + (highlighted ? focusedField(theme, text) : row.fixed ? theme.fg("muted", text) : text);
  };
  return [listDetailHeading(theme, paneHeadingText(profile, position, width), focused, managerTone.identity), ...Arr.map(shown, fieldLine)];
};

/** A body too short for panes shows the selected profile and field on one or two lines. */
const compactLines = (state: ProfileWorkspaceRenderState, theme: Theme, width: number): ReadonlyArray<string> => {
  const profile = selectedProfile(state);
  const candidate = state.draft.candidates[state.candidateIndex];
  const scope = state.target.kind === "profile-set" ? `${RouteEditor.SCOPE_LABELS[state.target.set.scope]} · ` : "";
  const prefix = `${theme.fg("muted", scope)}${theme.fg(managerTone.identity, profile)} · `;
  const summary = candidate
    ? workspaceCandidateSummary(candidate, profile, Math.max(0, width - visibleWidth(prefix)), state, theme)
    : theme.fg(state.draft.kind === "invalid" ? "error" : "muted", state.draft.kind);
  const selected = editorRows(state, profile)[state.fieldIndex];
  const fields = state.shell.state.pane === "detail";
  const field = selected ? `${selected.label}  ${fields && !selected.fixed ? selected.value : fieldValue(state, theme, selected)}` : "";
  return [prefix + summary, ...(selected ? [selected.fixed ? theme.fg("muted", field) : fields ? focusedField(theme, field) : field] : [])];
};

/** What Enter does on the focused field, or nothing for a fixed one. */
const fieldEnterVerb = (state: ProfileWorkspaceRenderState, row: ProfileWorkspaceRow | undefined): string | undefined => {
  if (!row || row.fixed) return undefined;
  if (row.scope === "profile") return "Add";
  if (row.field === "advanced") return state.expandedCandidates.has(row.candidateIndex) ? "Collapse" : "Expand";
  return "Change";
};

/**
 * The editor's hint bar. Each pane names its own movement and what Enter does; pairs that don't fit the bottom border wrap into rows above it, so the exit and
 * help stay in the border. `q` backs out one level like Esc, so expanded help names it in the exit pair.
 */
const workspaceFooter = (
  state: ProfileWorkspaceRenderState,
  keybindingLabel: ProfileWorkspaceRenderOptions["keybindingLabel"],
  inner: number,
): FramedKeyHints => {
  const keys = profileWorkspaceKeys(keybindingLabel, state.busy);
  // Aliases such as C-c belong in the expanded bar, not the default one.
  const { cancel, cancelAliases } = keys;
  // No key answers while a change is being written.
  if (state.busy) return { border: "", overflow: "" };
  const profiles = state.shell.state.pane === "list";
  const enter = profiles ? "Open" : fieldEnterVerb(state, editorRows(state, selectedProfile(state))[state.fieldIndex]);
  const count = state.draft.candidates.length;
  const hasCandidate = state.draft.candidates[state.candidateIndex] !== undefined;
  const session = state.target.kind === "session";
  const other = session ? "Saved profiles" : "Current session";
  const save = session && keyHint("s", "Save as set");
  // Saving is worth offering by default once the session differs from the set it is based on.
  const sessionChanged = state.changedProfiles.size > 0;
  return framedKeyHintBar(
    {
      hints: [
        moveKeyHint(keys.move),
        enter && keyHint(keys.confirm, enter),
        keyHint("m", "Model"),
        hasCandidate && keyHint("a", "Manage"),
        count > 0 && count < MAX_PROFILE_CANDIDATES && keyHint("+", "Add fallback"),
        state.canUndo && keyHint("u", "Undo"),
        sessionChanged && save,
        keyHint("Tab", other),
      ],
      // The expanded bar keeps every default pair and adds the rest of the editor's keys.
      more: [
        keyHint("j/k", "Move"),
        keyHint("←→", "Pane"),
        keyHint("h/l", "Pane"),
        keyHint(formatKeyIds(["shift+tab"]), other),
        count > 1 && keyHint("[ ]", "Candidate"),
        hasCandidate && keyHint("e", "Reasoning"),
        profiles && keyHint("/", "Search"),
        !sessionChanged && save,
      ],
      exit: profiles && session ? "top" : "nested",
      exitKey: cancel,
      exitAliases: [...cancelAliases, "q"],
    },
    state.hintsExpanded === true,
    inner,
  );
};

/** The editor's own confirmation as a prompt band; the border names the decision keys. */
const confirmationPrompt = (
  confirmation: ProfileWorkspaceConfirmation,
  theme: Theme,
  keybindingLabel: ProfileWorkspaceRenderOptions["keybindingLabel"],
): DashboardPrompt => {
  const keys = profileWorkspaceKeys(keybindingLabel, true);
  return {
    text: `${theme.fg("warning", theme.bold(confirmation.title))}\n${theme.fg("warning", confirmation.detail)}`,
    hint: joinKeyHints([keyHint(keys.confirm, confirmation.verb), exitKeyHint("decision", [], keys.cancel)]),
  };
};

export const renderProfileWorkspace = (state: ProfileWorkspaceRenderState, options: ProfileWorkspaceRenderOptions): string[] => {
  const { theme } = options;
  // The fields pane, or the choice list open in its place.
  const detail = (text: number, height: number) => (state.choices ? state.choices.renderBody(text, height) : editorLines(state, theme, text, height));
  return renderTwoPaneFrame({
    ...options,
    shell: state.shell,
    hasSelection: true,
    focusedPane: () => focusedPane(state),
    prompt: state.prompt ?? (state.confirmation ? confirmationPrompt(state.confirmation, theme, options.keybindingLabel) : undefined),
    page: state.choices,
    footer: (inner) => workspaceFooter(state, options.keybindingLabel, inner),
    ...profileTable(state, theme),
    compact: (text) => compactLines(state, theme, text),
    stackedListHeight: (bodyHeight) => stackedListHeight(bodyHeight, PROFILE_PANE_LINES),
    singleShowsDetail: false,
    detail,
  });
};
