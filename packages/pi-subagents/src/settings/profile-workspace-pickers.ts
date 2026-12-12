import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { ModelPickerPage } from "pi-cosmic-ui/manager/model-picker";
import { SearchableSelectPage, type SearchableSelectPageOptions } from "pi-cosmic-ui/manager/searchable-select";
import { PROFILE_DEFINITIONS } from "../profiles/definitions.ts";
import { PROFILE_IDS, type ProfileCandidate } from "../profiles/model.ts";
import { fastModeName, profileRouteOptionLabel, updateCandidateControls, updateCandidateModel } from "./profile-route-editor.ts";
import { fieldChoices, targetProfilePrimarySummary, type SelectableCandidateField } from "./ui/profile-workspace-model.ts";
import { profileWorkspaceActionChoices } from "./ui/profile-workspace-actions.ts";
import { selectChoice } from "./ui/profile-workspace-selectors.ts";
import { qualifiedProfileSetLabel } from "./ui/profile-set-picker-model.ts";
import { ProfileWorkspaceSave } from "./profile-workspace-save.ts";

export abstract class ProfileWorkspacePickers extends ProfileWorkspaceSave {
  private path(label: string, index?: number) {
    const target = this.target.kind === "session" ? "Current session" : qualifiedProfileSetLabel(this.target.set);
    return index === undefined ? `${target} › ${label}` : `${target} › ${this.profile()} › ${profileRouteOptionLabel(index)} › ${label}`;
  }

  private readonly cancelPicker = () => {
    this.selectPage = this.modelPicker = undefined;
    this.addingCandidate = false;
    this.message = undefined;
    this.renderSoon();
  };

  private choose<A>(options: Omit<SearchableSelectPageOptions<A>, "theme" | "getHeight" | "requestRender" | "cancel">) {
    this.selectPage = new SearchableSelectPage({
      ...this.options,
      ...options,
      select: (value) => {
        this.selectPage = undefined;
        options.select(value);
      },
      cancel: this.cancelPicker,
    });
    this.selectPage.focused = this.focusState;
    this.renderSoon();
  }

  protected openActions(): void {
    const draft = this.draft();
    const { candidateIndex } = this;
    if (!draft.candidates[candidateIndex]) return;
    this.choose({
      breadcrumb: this.path("Actions", candidateIndex),
      title: `Manage ${profileRouteOptionLabel(candidateIndex)}`,
      subtitle: "",
      choices: profileWorkspaceActionChoices(draft.candidates.length, candidateIndex),
      current: "",
      emptyText: "No actions are available",
      select: (action) => (action === "remove" ? this.arm(action) : this.performDraftAction(action)),
    });
  }

  protected showFieldPicker(candidate: ProfileCandidate, field: SelectableCandidateField, rowLabel: string): void {
    const { candidateIndex } = this;
    const label = Str.trim(rowLabel);
    const current = String(candidate[field] ?? false);
    const model = this.options.availableModel(candidate.model);
    const fast = candidate.openaiFastMode;
    this.choose({
      breadcrumb: this.path(label, candidateIndex),
      title: `Choose ${Str.toLowerCase(label)}`,
      subtitle: profileRouteOptionLabel(candidateIndex),
      choices: fieldChoices(field, this.profile(), model),
      current,
      markedValue: current,
      notice:
        field === "openaiFastMode" && fast && !model?.fastModes.includes(fast)
          ? `${fastModeName(fast)} is unavailable. Choose another mode or cancel to keep it.`
          : undefined,
      emptyText: "No matching values",
      select: (patch) => {
        this.candidateIndex = candidateIndex;
        this.applyCandidateUpdate(field === "writeIntent" ? updateCandidateControls(candidate, patch) : { candidate: { ...candidate, ...patch }, notices: [] });
      },
    });
  }

  protected openModelPicker(candidate: ProfileCandidate): void {
    const index = this.addingCandidate ? this.draft().candidates.length : this.candidateIndex;
    const { choices, scopedChoices = [], warning } = this.options.loadModelPicker(candidate);
    this.message = undefined;
    if (choices.length === 0) {
      this.addingCandidate = false;
      return this.notice("warning", warning ?? "No models are available for this selection.");
    }
    this.modelPicker = new ModelPickerPage({
      ...this.options,
      breadcrumb: this.path("Model", index),
      title: "Choose model",
      scopedModels: scopedChoices,
      allModels: choices,
      current: candidate.model,
      initialSearchMode: true,
      initialScope: Arr.some(scopedChoices, (option) => option.selector === candidate.model) ? "scoped" : "all",
      notice: warning,
      select: ({ selector, supportedEfforts, fastModes }) => {
        this.modelPicker = undefined;
        if (!this.addingCandidate) this.candidateIndex = index;
        this.applyCandidateUpdate(updateCandidateModel(candidate, selector, supportedEfforts, fastModes));
      },
      cancel: this.cancelPicker,
    });
    this.modelPicker.focused = this.focusState;
    this.renderSoon();
  }

  protected openProfileSearch(): void {
    this.choose<(typeof PROFILE_IDS)[number]>({
      breadcrumb: this.path("Search"),
      title: "Search profiles",
      subtitle: "",
      choices: Arr.map(PROFILE_IDS, (profile) => {
        const summary = targetProfilePrimarySummary(this.inspection, this.target, profile, this.options.parentModel);
        return selectChoice(profile, profile, summary, profile, `${profile} ${PROFILE_DEFINITIONS[profile].description} ${summary}`);
      }),
      current: this.profile(),
      initialSearchMode: true,
      cancelBehavior: "close",
      emptyText: "No matching profiles",
      select: (profile) => {
        this.selectProfileRow(PROFILE_IDS.indexOf(profile));
        this.focusPane("fields");
        this.renderSoon();
      },
    });
  }
}
