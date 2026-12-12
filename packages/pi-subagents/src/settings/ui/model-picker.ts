import * as Arr from "effect/Array";
import { boundedMiddle, modelSelector, type ModelPickerModel } from "pi-cosmic-ui/manager/model-picker";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { isSafeNativeModelSelector } from "../../profiles/model.ts";
import type { SubagentEffort } from "../../domain/routing.ts";
import type { ProjectedPiModel } from "../profile-model-catalog.ts";
import { type ProfileFastModes } from "../profile-route-editor.ts";
import { candidateModelLabel } from "./profile-workspace-model.ts";

export interface ProfileModelOption extends ModelPickerModel {
  readonly selector: string;
  readonly supportedEfforts?: ReadonlyArray<SubagentEffort> | undefined;
  readonly fastModes: ProfileFastModes;
}

// Pseudo models, such as inherit, are pinned above the provider groups.
const pseudoModel = (selector: string) => ({ provider: "profile", id: selector, selector, pinned: true });

export function createPiModelOptions(input: {
  readonly models: ReadonlyArray<ProjectedPiModel>;
  readonly parentModel?: ProjectedPiModel | undefined;
}): ProfileModelOption[] {
  const models = Arr.flatMap(input.models, (model) => {
    const selector = modelSelector(model);
    return isSafeNativeModelSelector(selector) ? [{ ...model, selector }] : [];
  });
  const parent = input.parentModel;
  const canonical = parent ? modelSelector(parent) : undefined;
  return [
    {
      ...pseudoModel("parent"),
      // The same name the editor gives an inherited model: `inherit (provider/model)`.
      label: candidateModelLabel({ model: "parent" }, canonical === undefined ? undefined : boundedMiddle(sanitizeTerminalLine(canonical), 72)),
      description: parent
        ? `${parent.name ? `${boundedMiddle(sanitizeTerminalLine(parent.name), 48)} · ` : ""}${parent.reasoning ? "supports reasoning" : "no reasoning"} · reasoning levels: ${Arr.join(parent.supportedEfforts, ", ") || "none"}`
        : "Inherit the current Pi model when this run starts",
      searchText: `inherit parent ${canonical ?? "active model"} ${parent?.name ?? ""}`,
      supportedEfforts: parent?.supportedEfforts,
      fastModes: parent?.fastModes ?? [],
    },
    ...models,
  ];
}

export const retainUnavailableCurrent = (current: string, options: ReadonlyArray<ProfileModelOption>): ReadonlyArray<ProfileModelOption> =>
  Arr.some(options, (option) => option.selector === current)
    ? options
    : [
        {
          ...pseudoModel(current),
          label: `${current} (unavailable)`,
          searchText: `${current} current unavailable configured`,
          available: false,
          unavailableReason: "Configured model is unavailable; choose another model or cancel to keep it",
          fastModes: [],
        },
        ...options,
      ];
