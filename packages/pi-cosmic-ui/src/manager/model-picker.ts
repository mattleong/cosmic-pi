import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  type Component,
  type Focusable,
  type SelectItem,
} from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { keyHint } from "./key-labels.ts";
import { managerTone } from "./style.ts";
import {
  SearchableSelectPage,
  type SearchableSelectHostOptions,
  type SearchableSelectPageChoice,
} from "./searchable-select.ts";

export interface ModelPickerModel {
  readonly provider: string;
  readonly id: string;
  readonly selector?: string | undefined;
  readonly name?: string | undefined;
  readonly reasoning?: boolean | undefined;
  readonly supportedEfforts?: ReadonlyArray<string> | undefined;
  readonly available?: boolean | undefined;
  readonly unavailableReason?: string | undefined;
  readonly label?: string | undefined;
  readonly description?: string | undefined;
  readonly searchText?: string | undefined;
  /**
   * Listed first, outside the provider groups, under its whole label or selector: an inherit row,
   * or a configured model that is no longer available.
   */
  readonly pinned?: boolean | undefined;
}

type ModelPickerScope = "scoped" | "all";

export const modelSelector = (
  model: Pick<ModelPickerModel, "provider" | "id" | "selector">,
): string => model.selector ?? `${model.provider}/${model.id}`;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const boundedMiddle = (value: string, maximum: number): string => {
  const characters = Array.from(graphemes.segment(value), ({ segment }) => segment);
  if (characters.length <= maximum) return value;
  const left = Math.max(1, Math.floor((maximum - 1) / 2));
  return `${Arr.join(characters.slice(0, left), "")}…${Arr.join(characters.slice(characters.length - (maximum - left - 1)), "")}`;
};

// Under its provider's heading a model reads as its id; the selector stays its value and search text.
const groupedLabel = (model: ModelPickerModel, selector: string): string => {
  if (model.pinned) return selector;
  const prefix = `${sanitizeTerminalLine(model.provider)}/`;
  return Fn.pipe(selector, Str.startsWith(prefix))
    ? Fn.pipe(selector, Str.slice(prefix.length))
    : selector;
};

// The picker marks the current model `(•)`, so the label doesn't repeat it.
const modelItem = (model: ModelPickerModel): SelectItem => {
  const selector = sanitizeTerminalLine(modelSelector(model));
  const unavailable = model.available === false;
  const status = unavailable ? " (unavailable)" : "";
  const unavailableReason = unavailable
    ? sanitizeTerminalLine(model.unavailableReason ?? "Model is unavailable")
    : undefined;
  if (model.label) {
    const label = sanitizeTerminalLine(model.label);
    const description = unavailableReason ?? model.description;
    return {
      value: selector,
      label: /\bunavailable\b/i.test(label) ? label : `${label}${status}`,
      ...(description && { description: sanitizeTerminalLine(description) }),
    };
  }
  const efforts =
    Arr.join(Arr.map(model.supportedEfforts ?? [], sanitizeTerminalLine), ", ") || "default";
  const name =
    model.name && model.name !== model.id
      ? `${boundedMiddle(sanitizeTerminalLine(model.name), 48)} · `
      : "";
  return {
    value: selector,
    label: `${boundedMiddle(groupedLabel(model, selector), 88)}${status}`,
    description:
      unavailableReason ??
      `${name}${model.reasoning ? "supports reasoning" : "no reasoning"} · reasoning levels: ${efforts}`,
  };
};

export const createModelPickerChoices = <M extends ModelPickerModel>(
  models: ReadonlyArray<M>,
): Array<SearchableSelectPageChoice<M>> =>
  Arr.map(models, (model) => {
    const item = modelItem(model);
    return {
      value: item.value,
      item,
      searchText: sanitizeTerminalLine(model.searchText ?? `${item.value} ${model.name ?? ""}`),
      payload: model,
      tone: managerTone.value,
      enabled: model.available !== false,
      disabledReason: model.available === false ? (item.description ?? "") : undefined,
      group: model.pinned ? undefined : sanitizeTerminalLine(model.provider),
    };
  });

export interface ModelPickerPageOptions<
  M extends ModelPickerModel,
> extends SearchableSelectHostOptions {
  readonly theme: Theme;
  readonly breadcrumb?: string | undefined;
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly scopedModels: ReadonlyArray<M>;
  readonly allModels?: ReadonlyArray<M> | undefined;
  readonly initialScope?: ModelPickerScope | undefined;
  readonly initialSearchMode?: boolean | undefined;
  readonly current?: string | undefined;
  readonly notice?: string | undefined;
  readonly select: (model: M) => void;
  readonly cancel: () => void;
}

export class ModelPickerPage<M extends ModelPickerModel> implements Component, Focusable {
  private readonly options: ModelPickerPageOptions<M>;
  private readonly canScope: boolean;
  private scope: ModelPickerScope;
  private page: SearchableSelectPage<M>;

  constructor(options: ModelPickerPageOptions<M>) {
    this.options = options;
    this.canScope = Boolean(options.allModels && options.scopedModels.length > 0);
    this.scope = this.canScope ? (options.initialScope ?? "scoped") : "all";
    this.page = this.buildPage();
  }

  get focused(): boolean {
    return this.page.focused;
  }

  set focused(value: boolean) {
    this.page.focused = value;
  }

  get activeScope(): ModelPickerScope {
    return this.scope;
  }

  private buildPage(previous?: SearchableSelectPage<M>): SearchableSelectPage<M> {
    const { scopedModels, allModels, subtitle, current, initialSearchMode } = this.options;
    const scoped = this.scope === "scoped";
    const search = previous?.searchState;
    const scope = scoped ? "Scoped models" : "All authenticated models";
    const hint = keyHint("Tab", scoped ? "All models" : "Scoped models");
    return new SearchableSelectPage({
      ...this.options,
      breadcrumb: this.options.breadcrumb ?? "/models",
      title: this.options.title ?? "Choose model",
      subtitle: this.canScope ? `${subtitle ? `${subtitle} · ` : ""}${scope}` : (subtitle ?? ""),
      choices: createModelPickerChoices(scoped ? scopedModels : (allModels ?? scopedModels)),
      current: previous?.selectedValue ?? current,
      markedValue: current,
      emptyText: "No matching models",
      initialQuery: search?.query,
      initialSearchMode: search?.active ?? initialSearchMode,
      cancelBehavior: initialSearchMode ? "close" : "clear-search",
      hints: [this.canScope ? hint : undefined],
      select: (model) => this.options.select(model),
    });
  }

  handleInput(data: string): void {
    if (this.canScope && (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab")))) {
      const { focused } = this.page;
      this.scope = this.scope === "scoped" ? "all" : "scoped";
      this.page = this.buildPage(this.page);
      this.page.focused = focused;
      this.options.requestRender();
      return;
    }
    this.page.handleInput(data);
  }

  render(width: number): string[] {
    return this.page.render(width);
  }

  invalidate(): void {
    this.page.invalidate();
  }
}
