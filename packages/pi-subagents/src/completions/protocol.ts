import type { CompletionGenerationRecord, SubagentRunView } from "../run/model.ts";

/** Delivery adds current identity, route and workspace facts to the assignment's immutable outcome. */
export interface SubagentCompletionNotification
  extends CompletionGenerationRecord, Pick<SubagentRunView, "id" | "name" | "nextCandidate" | "workspaceId" | "workspaceOutcome"> {
  readonly profile?: string | undefined;
}

export type SubagentNotification =
  | { readonly type: "completed"; readonly runs: ReadonlyArray<SubagentCompletionNotification> }
  | {
      readonly type: "question";
      readonly id: string;
      readonly name: string;
      readonly requestId: string;
      readonly questionId?: string | undefined;
      readonly message: string;
      readonly generation: number;
    };

export interface SubagentNotificationDelivery {
  readonly deliveredCompletionKeys?: ReadonlyArray<string> | undefined;
  readonly actionAccepted?: boolean | undefined;
  /** The ancestor run that took a question notice; absent when the root session took it. */
  readonly recipientRunId?: string | undefined;
}

export type SubagentNotifier = (notification: SubagentNotification) => SubagentNotificationDelivery | undefined;
