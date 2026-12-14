import * as Schema from "effect/Schema";
import { fieldSources, type ConfigDiagnostic, type SettingSource } from "pi-cosmic-core/config/tolerant-fields";
import type { ScopedConfigMetadata } from "pi-cosmic-core";

export const FOOTER_DENSITIES = ["auto", "comfortable", "compact"] as const;

export const FooterDensitySchema = Schema.Literals(FOOTER_DENSITIES);
export type FooterDensity = typeof FooterDensitySchema.Type;

type FooterConfig = Readonly<{ enabled: boolean; density: FooterDensity; order: readonly string[]; hidden: readonly string[] }>;

export interface ResolvedCosmicUiConfig extends ScopedConfigMetadata {
  readonly diagnostics: readonly ConfigDiagnostic[];
  readonly sources: { readonly footer: Readonly<Record<keyof FooterConfig, SettingSource>> };
  readonly footer: FooterConfig;
}

export const DEFAULT_FOOTER_ORDER = [
  "model",
  "effort",
  "location",
  "openai.fast",
  "branch",
  "pullRequest",
  "subagents",
  "git",
  "context",
  "session",
  "metrics",
  "openai.usage",
  "extensions",
] as const;

export const DEFAULT_CONFIG = { footer: { enabled: true, density: "auto", order: DEFAULT_FOOTER_ORDER, hidden: [] } } satisfies {
  readonly footer: FooterConfig;
};

export const defaultResolvedCosmicUiConfig = (): ResolvedCosmicUiConfig => ({
  configPath: "",
  diagnostics: [],
  sources: { footer: fieldSources(DEFAULT_CONFIG.footer) },
  projectConfigPath: "",
  globalConfigPath: "",
  projectConfigExists: false,
  globalConfigExists: false,
  footer: { ...DEFAULT_CONFIG.footer, order: [...DEFAULT_CONFIG.footer.order], hidden: [...DEFAULT_CONFIG.footer.hidden] },
});
