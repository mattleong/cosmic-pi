import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { modelSelector } from "pi-cosmic-ui/manager/model-picker";
import { decodeSubagentEffort, type SubagentEffort } from "../domain/routing.ts";
import { isSafeNativeModelSelector, type ProfileCandidate } from "../profiles/model.ts";
import { createPiModelOptions, retainUnavailableCurrent, type ProfileModelOption } from "./ui/model-picker.ts";
import { profileFastModes, type ProfileFastModes } from "./profile-route-editor.ts";

export interface ProjectedPiModel {
  readonly provider: string;
  readonly id: string;
  readonly name?: string | undefined;
  readonly reasoning: boolean;
  readonly fastModes: ProfileFastModes;
  readonly supportedEfforts: ReadonlyArray<SubagentEffort>;
}

interface ProfileModelCatalogSnapshot {
  readonly piModels: ReadonlyArray<ProjectedPiModel>;
  readonly bySelector: Readonly<Record<string, ProjectedPiModel>>;
  readonly scopedPiModels: ReadonlyArray<ProjectedPiModel>;
}

export type ProfileModelRegistryRefreshResult = Readonly<{ aborted: boolean; errors?: ReadonlyMap<string, Error> | undefined }>;

export interface ProfileModelRegistry {
  readonly getAvailable: () => ReadonlyArray<Model<Api>>;
  readonly getError: () => string | undefined;
  readonly refresh: (options?: { readonly signal: AbortSignal }) => Promise<ProfileModelRegistryRefreshResult>;
}

type ProfileModelCatalogRefresh = "updated" | "failed" | "aborted";

const freezeCatalogSnapshot = (models: ReadonlyArray<ProjectedPiModel>, scopedModels: ReadonlyArray<ProjectedPiModel> = models): ProfileModelCatalogSnapshot =>
  freezeSnapshot({ piModels: models, scopedPiModels: scopedModels, bySelector: Rec.fromIterableBy(models, modelSelector) });

const projectPiModel = (model: Model<Api>): ProjectedPiModel => {
  const efforts = Arr.flatMap(getSupportedThinkingLevels(model), (effort) => {
    const decoded = decodeSubagentEffort(effort);
    return decoded ? [decoded] : [];
  });
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    fastModes: profileFastModes(modelSelector(model)),
    supportedEfforts: efforts,
  };
};

const projectRegistry = (registry: ProfileModelRegistry, scopedSelectors: ReadonlySet<string>): ProfileModelCatalogSnapshot | undefined =>
  invokeHostCallback(() => {
    const models = Arr.map(registry.getAvailable(), projectPiModel);
    const scopedModels = scopedSelectors.size === 0 ? models : Arr.filter(models, (model) => scopedSelectors.has(modelSelector(model)));
    return freezeCatalogSnapshot(models, scopedModels);
  }, undefined);

export class ProfileModelCatalog {
  private snapshot: ProfileModelCatalogSnapshot;
  private readonly registry: ProfileModelRegistry;
  private readonly scopedSelectors: ReadonlySet<string>;

  constructor(registry: ProfileModelRegistry, scopedModels: ReadonlyArray<Model<Api>> = []) {
    this.registry = registry;
    this.scopedSelectors = new Set(Arr.map(scopedModels, (model) => modelSelector(model)));
    this.snapshot = projectRegistry(registry, this.scopedSelectors) ?? freezeCatalogSnapshot([]);
  }

  capture(): ProfileModelCatalogSnapshot {
    return this.snapshot;
  }

  refresh(): Effect.Effect<ProfileModelCatalogRefresh> {
    return Effect.gen({ self: this }, function* () {
      const refreshResult = yield* Effect.tryPromise((signal) => this.registry.refresh({ signal }));
      if (refreshResult.aborted) return "aborted" as const;
      if (refreshResult.errors && refreshResult.errors.size > 0) return "failed" as const;
      // A registry that throws or reports an error leaves the previous snapshot in place.
      const projected = yield* Effect.try(() => (this.registry.getError() ? undefined : projectRegistry(this.registry, this.scopedSelectors)));
      if (!projected) return "failed" as const;
      this.snapshot = projected;
      return "updated" as const;
    }).pipe(Effect.orElseSucceed((): ProfileModelCatalogRefresh => "failed"));
  }
}

export interface CandidateModelPickerData {
  readonly choices: ReadonlyArray<ProfileModelOption>;
  readonly scopedChoices?: ReadonlyArray<ProfileModelOption> | undefined;
  readonly warning?: string | undefined;
}

type CandidateModelPickerInput = Readonly<{ candidate: ProfileCandidate; piCatalog: ProfileModelCatalogSnapshot; parentSelector?: string | undefined }>;

export const availableCandidateModel = (selector: string, catalog: ProfileModelCatalogSnapshot, parentSelector?: string) => {
  const resolved = selector === "parent" ? parentSelector : selector;
  return resolved ? catalog.bySelector[resolved] : undefined;
};

export function loadCandidateModelPicker({ candidate, piCatalog: snapshot, parentSelector }: CandidateModelPickerInput): CandidateModelPickerData {
  const parentModel = parentSelector ? snapshot.bySelector[parentSelector] : undefined;
  const optionsFor = (models: ReadonlyArray<ProjectedPiModel>) => retainUnavailableCurrent(candidate.model, createPiModelOptions({ models, parentModel }));
  const choices = optionsFor(snapshot.piModels);
  const unsafeModels = Arr.filter(snapshot.piModels, (model) => !isSafeNativeModelSelector(modelSelector(model))).length;
  const warnings: string[] = [];
  if (choices[0]?.available === false) warnings.push("The configured model is not available right now. Keep it unchanged or choose another model.");
  if (unsafeModels) warnings.push(`${unsafeModels} model${unsafeModels === 1 ? " was" : "s were"} left out because the model name could not be used safely.`);
  return { choices, scopedChoices: optionsFor(snapshot.scopedPiModels), ...(warnings.length > 0 && { warning: Arr.join(warnings, " ") }) };
}
