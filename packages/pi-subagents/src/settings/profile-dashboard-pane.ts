import { matchesKey, type Focusable } from "@earendil-works/pi-tui";
import { ListDetailShell } from "pi-cosmic-ui/manager/list-detail-shell";
import type { ModelPickerPage } from "pi-cosmic-ui/manager/model-picker";
import { SearchableSelectPage, type SearchableSelectPageOptions } from "pi-cosmic-ui/manager/searchable-select";
import type { ProfileModelOption } from "./ui/model-picker.ts";
import type { DashboardPrompt } from "./ui/profile-dashboard-render.ts";
import { withoutNavigationKeys } from "./ui/profile-workspace-keys.ts";
import type { ProfileEditorModels } from "./ui/profile-workspace-model.ts";
import type { DashboardPaneHost } from "./ui/two-pane-frame.ts";

/** An embedded select page as the editor drives it, whatever its choices carry. */
export type ProfileWorkspaceSelectPage = Pick<SearchableSelectPage<unknown>, "focused" | "handleInput" | "invalidate" | "renderBody" | "keyHints">;

/** Both dashboard panes keep focus and keys with an open picker until it closes. */
export abstract class ProfileDashboardPane<Host extends DashboardPaneHost & ProfileEditorModels, Kind extends string> implements Focusable {
  protected readonly shell = new ListDetailShell();
  protected readonly keymap = this.shell.keymap;
  protected hintsExpanded = false;
  protected modelPicker: ModelPickerPage<ProfileModelOption> | undefined;
  protected selectPage: ProfileWorkspaceSelectPage | undefined;
  protected disposed = false;
  protected options: Host;
  protected message: { readonly kind: Kind; readonly text: string } | undefined;
  private focusState = false;

  constructor(options: Host) {
    this.options = { ...options, matchesKeybinding: withoutNavigationKeys(options.matchesKeybinding) };
  }

  get focused(): boolean {
    return this.focusState;
  }
  set focused(value: boolean) {
    this.focusState = value;
    if (this.modelPicker) this.modelPicker.focused = value;
    if (this.selectPage) this.selectPage.focused = value;
  }
  /** A transient message for the host's status row. */
  get status() {
    return this.message;
  }
  protected notice(kind: Kind, text: string): void {
    this.message = { kind, text };
    this.renderSoon();
  }
  protected abstract renderSoon(): void;
  protected abstract readonly cancelPicker: () => void;

  protected choose<A>(options: Omit<SearchableSelectPageOptions<A>, "theme" | "getHeight" | "requestRender" | "cancel">) {
    this.selectPage = new SearchableSelectPage({
      ...this.options,
      ...options,
      select: (value) => {
        this.selectPage = undefined;
        options.select(value);
      },
      cancel: this.cancelPicker,
    });
    this.selectPage.focused = this.focused;
    this.renderSoon();
  }

  protected abstract handlePaneInput(data: string): void;
  handleInput(data: string): void {
    if (this.disposed) return;
    const page = this.modelPicker ?? this.selectPage;
    if (!page) this.handlePaneInput(data);
    else if (!matchesKey(data, "right")) page.handleInput(data);
  }

  protected navigation(data: string, reservedKeys: ReadonlySet<string>) {
    return this.keymap.resolve(data, { mode: "navigation", matchesKeybinding: this.options.matchesKeybinding, reservedKeys });
  }

  protected paneState(prompt?: DashboardPrompt) {
    const { parentModel, availableModel } = this.options;
    return { parentModel, availableModel, shell: this.shell, hintsExpanded: this.hintsExpanded, prompt };
  }
  abstract renderWithPrompt(width: number, prompt?: DashboardPrompt): string[];
  render(width: number): string[] {
    return this.renderWithPrompt(width);
  }
  invalidate(): void {
    this.modelPicker?.invalidate();
    this.selectPage?.invalidate();
  }
  dispose(): void {
    this.disposed = true;
    this.modelPicker = undefined;
    this.selectPage = undefined;
  }
}
