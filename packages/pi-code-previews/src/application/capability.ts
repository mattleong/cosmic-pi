import { renderingHistory } from "pi-tool-presentation/rendering";
import { setSettingsRunner } from "pi-tool-presentation/settings";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Layer from "effect/Layer";
import { type nodeFilePlatformLayer } from "pi-cosmic-core";
import type { CodePreviewSettingsService } from "pi-tool-presentation/settings";
import type { CodePreviewSyntaxService } from "../syntax/service";
import type { CodePreviewWriteService } from "../write/service";
import type { CodePreviewSchedulerServiceContract } from "pi-tool-presentation";

type SessionRequirements = CodePreviewSettingsService | CodePreviewSyntaxService | CodePreviewWriteService | Layer.Success<typeof nodeFilePlatformLayer>;

class CodePreviewSessionUnavailable extends Schema.TaggedError<CodePreviewSessionUnavailable, { readonly brand: unique symbol }>()(
  "CodePreviewSessionUnavailable",
  { operation: Schema.String, message: Schema.String },
) {}

export interface CodePreviewSessionCapability extends CodePreviewSchedulerServiceContract {
  readonly run: <A, E>(effect: Effect.Effect<A, E, SessionRequirements>, signal?: AbortSignal) => Promise<A>;
}

let activeCapability: CodePreviewSessionCapability | undefined;

export function installCodePreviewSessionCapability(capability: CodePreviewSessionCapability | undefined): void {
  activeCapability = capability;
  setSettingsRunner(capability?.run);
}

export function clearCodePreviewSessionCapability(expected?: CodePreviewSessionCapability): void {
  if (!expected || activeCapability === expected) installCodePreviewSessionCapability(undefined);
}

export function captureCodePreviewSessionCapability(): CodePreviewSessionCapability | undefined {
  return renderingHistory() ? undefined : activeCapability;
}

export function hasCodePreviewSessionCapability(): boolean {
  return activeCapability !== undefined;
}

export function runCodePreviewSessionEffect<A, E>(effect: Effect.Effect<A, E, SessionRequirements>, signal?: AbortSignal): Promise<A> {
  return activeCapability?.run(effect, signal) ?? rejectInactiveCodePreviewSession("run");
}

export function rejectInactiveCodePreviewSession(operation: string): Promise<never> {
  return Promise.reject(CodePreviewSessionUnavailable.make({ operation, message: "Code Previews session is not active." }));
}
