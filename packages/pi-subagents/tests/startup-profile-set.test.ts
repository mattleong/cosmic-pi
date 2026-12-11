import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { provideBuiltLayer } from "pi-cosmic-core/testing";
import type { ResolvedSubagentConfig } from "../src/config/options.ts";
import { subagentConfigDecoder } from "../src/config/schema.ts";
import { resolveStartupProfileSet } from "../src/config/startup-profile-set.ts";
import { SubagentConfigStore, type SubagentConfigStoreContract } from "../src/config/store.ts";
import {
  SubagentProfileService,
  subagentProfileServiceLayer,
  type SubagentProfileLayerOptions,
} from "../src/profiles/service.ts";
import { decodeSessionProfileRestore } from "../src/profiles/session-overrides.ts";
import {
  INVALID_ROUTE,
  resolveTestConfig,
  type ConfigDocumentValue,
} from "./fixtures/profile-settings-inspection.ts";
import { completeBaseline, declaredCandidate } from "./fixtures/profiles.ts";

const reviewer = (model: string) => ({ profiles: { reviewer: declaredCandidate(model) } });

const GLOBAL = {
  version: 6,
  defaultProfileSet: "default",
  profileSets: {
    default: {
      profiles: {
        reviewer: declaredCandidate("openai/global-default"),
        explorer: declaredCandidate("openai/global-explorer"),
      },
    },
    shared: reviewer("openai/global-shared"),
    "global only": reviewer("openai/global-only"),
    broken: { profiles: { reviewer: INVALID_ROUTE } },
  },
} satisfies ConfigDocumentValue;

const PROJECT = {
  version: 6,
  defaultProfileSet: "default",
  profileSets: {
    default: { profiles: { worker: declaredCandidate("openai/project-worker") } },
    shared: reviewer("openai/project-shared"),
    "project-only": reviewer("openai/project-only"),
  },
} satisfies ConfigDocumentValue;

const inspection = (projectTrusted = true) => ({
  config: resolveTestConfig(GLOBAL, PROJECT, projectTrusted),
  global: subagentConfigDecoder("global")(GLOBAL),
  // The store reads no project document for an untrusted project.
  project: projectTrusted ? subagentConfigDecoder("project")(PROJECT) : undefined,
  projectTrusted,
});

const startWith = (raw: string | undefined, projectTrusted = true) => {
  const inspected = inspection(projectTrusted);
  return {
    base: inspected.config,
    config: resolveStartupProfileSet(inspected.config, inspected, raw),
  };
};

const reviewerModel = (config: ResolvedSubagentConfig) =>
  config.profiles.reviewer.candidates[0]?.model;

const expectSavedDefault = ({ base, config }: ReturnType<typeof startWith>) => {
  expect(config.currentProfileSet).toEqual(base.currentProfileSet);
  expect(config.profiles).toEqual(base.profiles);
  expect(config.profileSources).toEqual(base.profileSources);
  expect(config.startupProfileSetIssue).toEqual(expect.any(String));
};

describe("startup profile set flag", () => {
  it("is no request when absent or blank", () => {
    for (const raw of [undefined, "", "   "]) {
      const { base, config } = startWith(raw);
      expect(config).toBe(base);
    }
  });

  it("resolves a bare name saved in one scope from that scope", () => {
    const global = startWith("global only").config;
    expect(global.currentProfileSet).toEqual({ scope: "global", name: "global only" });
    expect(reviewerModel(global)).toBe("openai/global-only");
    expect(global.startupProfileSetIssue).toBeUndefined();

    const project = startWith("project-only").config;
    expect(project.currentProfileSet).toEqual({ scope: "project", name: "project-only" });
    expect(reviewerModel(project)).toBe("openai/project-only");
  });

  it("resolves a prefixed name from its scope, trimming the value", () => {
    for (const [raw, scope] of [
      [" project:shared ", "project"],
      ["global: shared", "global"],
    ] as const) {
      const { config } = startWith(raw);
      expect(config.currentProfileSet).toEqual({ scope, name: "shared" });
      expect(reviewerModel(config)).toBe(`openai/${scope}-shared`);
      expect(config.startupProfileSetIssue).toBeUndefined();
    }
  });

  it("layers a global set over built-ins and a project set over the global default", () => {
    const global = startWith("global:shared").config;
    expect(global.profileSources).toMatchObject({ explorer: "builtin", worker: "builtin" });
    expect(global.profiles.explorer.candidates[0]?.model).toBe("parent");

    const project = startWith("project:shared").config;
    // The project default's worker is not part of another project set.
    expect(project.profileSources).toMatchObject({
      reviewer: "project",
      explorer: "global",
      worker: "builtin",
    });
    expect(project.profiles.explorer.candidates[0]?.model).toBe("openai/global-explorer");
  });

  it("keeps the saved default for a name saved in both scopes", () => {
    expectSavedDefault(startWith("shared"));
  });

  it("ignores project sets in an untrusted project", () => {
    const bare = startWith("shared", false).config;
    expect(bare.currentProfileSet).toEqual({ scope: "global", name: "shared" });
    expectSavedDefault(startWith("project:project-only", false));
    expectSavedDefault(startWith("project-only", false));
  });

  it("keeps the saved default for missing, invalid, and unusable sets", () => {
    for (const raw of [
      "missing",
      "global:project-only",
      "project:global only",
      "broken",
      "global:broken",
      "bad/name",
      "other:shared",
      "project:shared:extra",
      "project:",
    ])
      expectSavedDefault(startWith(raw));
  });
});

const unexpectedStoreCall = () =>
  Effect.die(new Error("The profile service only reads configuration."));

const inspectingStore = (projectTrusted = true): SubagentConfigStoreContract => {
  const inspected = inspection(projectTrusted);
  return {
    load: () => Effect.succeed(inspected.config),
    inspect: () => Effect.succeed(inspected),
    patchSessionHost: unexpectedStoreCall,
    patchProfile: unexpectedStoreCall,
    restoreProfileDeclaration: unexpectedStoreCall,
    patchDefaultProfileSet: unexpectedStoreCall,
    createProfileSetFromSnapshot: unexpectedStoreCall,
    copyProfileSet: unexpectedStoreCall,
    renameProfileSet: unexpectedStoreCall,
    deleteProfileSet: unexpectedStoreCall,
    patchWriterWorkspace: unexpectedStoreCall,
    patchNesting: unexpectedStoreCall,
    patchDelegation: unexpectedStoreCall,
  };
};

const capture = (options: Partial<SubagentProfileLayerOptions>) => {
  const issues: string[] = [];
  return SubagentProfileService.use((service) => service.capture).pipe(
    provideBuiltLayer(
      subagentProfileServiceLayer({
        cwd: "/repo",
        agentDirectory: "/agent",
        projectTrusted: true,
        reportStartupProfileSetIssue: (issue) => issues.push(issue),
        ...options,
      }).pipe(Layer.provide(Layer.succeed(SubagentConfigStore, inspectingStore()))),
    ),
    Effect.map((snapshot) => ({ snapshot, issues })),
  );
};

/** A reload handoff whose session used Global/saved in place of the configured set. */
const keptBaselineRestore = () =>
  decodeSessionProfileRestore({
    revision: 4,
    overrides: {},
    baseline: completeBaseline("global"),
  });

/** A reload handoff whose baseline no longer decodes. */
const lostBaselineRestore = () =>
  decodeSessionProfileRestore({ revision: 4, overrides: {}, baseline: { origin: "unknown" } });

describe("startup profile set in the session's profile service", () => {
  it.effect("starts the session from the flagged set", () =>
    Effect.gen(function* () {
      const { snapshot, issues } = yield* capture({ startupProfileSet: "global:shared" });
      expect(snapshot.baseline.origin).toEqual({ scope: "global", name: "shared" });
      expect(reviewerModel(snapshot.effectiveConfig)).toBe("openai/global-shared");
      expect(issues).toEqual([]);
    }),
  );

  it.effect("starts a bad flag from the same baseline as no flag and reports why once", () =>
    Effect.gen(function* () {
      const plain = yield* capture({});
      const { snapshot, issues } = yield* capture({ startupProfileSet: "shared" });
      expect(snapshot.baseline).toEqual(plain.snapshot.baseline);
      expect(snapshot.effectiveConfig.profiles).toEqual(plain.snapshot.effectiveConfig.profiles);
      expect(issues).toHaveLength(1);
      // The doctor reads the reason from the session's base configuration.
      expect(snapshot.baseConfig.startupProfileSetIssue).toBe(issues[0]);
    }),
  );

  it.effect("keeps a reload handoff's in-session set over the flag without a warning", () =>
    Effect.gen(function* () {
      for (const startupProfileSet of ["global:shared", "shared"]) {
        const { snapshot, issues } = yield* capture({
          startupProfileSet,
          restoredSession: keptBaselineRestore(),
        });
        expect(snapshot.baseline.origin).toEqual({ scope: "global", name: "saved" });
        expect(issues).toEqual([]);
      }
    }),
  );

  it.effect("falls back to the flagged set when a reload loses its baseline", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* capture({
        startupProfileSet: "project-only",
        restoredSession: lostBaselineRestore(),
      });
      expect(snapshot.baseline.origin).toEqual({ scope: "project", name: "project-only" });
      expect(reviewerModel(snapshot.effectiveConfig)).toBe("openai/project-only");

      const bad = yield* capture({
        startupProfileSet: "missing",
        restoredSession: lostBaselineRestore(),
      });
      expect(bad.issues).toHaveLength(1);
    }),
  );

  it.effect("keeps a /tree runtime's base configuration and ignores the flag", () =>
    Effect.gen(function* () {
      const started = yield* capture({ startupProfileSet: "global:shared" });
      const tree = yield* capture({
        sessionBaseConfig: started.snapshot.baseConfig,
        startupProfileSet: "project:shared",
      });
      expect(tree.snapshot.baseline.origin).toEqual({ scope: "global", name: "shared" });
      expect(tree.issues).toEqual([]);
    }),
  );
});
