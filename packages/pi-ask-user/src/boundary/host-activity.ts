import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  registerActivityProvider,
  type ActivityEvents,
  type ActivityItem,
  type ActivityProviderRegistration,
} from "pi-cosmic-ui/activity";
import type { QuestionnaireActivity } from "../questionnaire/service.ts";
import { titleLabel } from "../ui/layout.ts";
import { RESUME_HINT, type AskUserDialogBridge } from "./host-ui.ts";

// The same words the questionnaire tool rows use for each state.
const PHASE_SUMMARIES = {
  open: "needs your input",
  // Activity renders a hidden row's summary verbatim as its resume affordance.
  hidden: RESUME_HINT,
  closing: "closing",
} as const;
const SETTLED_SUMMARIES = {
  submitted: "answered",
  cancelled: "cancelled",
  failed: "failed",
} as const;

interface Row {
  readonly item: ActivityItem;
  readonly cancel?: Effect.Effect<void>;
  readonly token?: number | undefined;
}

export function createQuestionnaireActivity(options: {
  readonly bridge: AskUserDialogBridge;
  readonly isCurrent: () => boolean;
  readonly run: (effect: Effect.Effect<void>, signal: AbortSignal) => Promise<void>;
}) {
  const cancelAction = {
    id: "cancel",
    label: "Cancel",
    confirmation: "Cancel this questionnaire? Draft answers will be discarded.",
    handoff: false,
  };
  const resumeAction = { id: "resume", label: "Resume", handoff: true };
  const rows = new Map<string, Row>();
  let registration: ActivityProviderRegistration | undefined;
  let revision = 0;
  let live = true;
  const current = () => live && options.isCurrent();
  const publish = () => {
    if (current()) registration?.publish();
  };
  const set = (id: string, row: Row) => {
    rows.set(id, { ...row, item: Object.freeze({ ...row.item, revision: String(++revision) }) });
    publish();
  };
  const transition = (operation: () => void) =>
    Effect.try(() => {
      if (current()) operation();
    }).pipe(Effect.ignore);
  const observer: QuestionnaireActivity = {
    admitted: (id, request, cancel) =>
      transition(() => {
        const { questions } = request;
        set(id, {
          cancel,
          item: {
            id,
            kind: "question",
            title: Arr.join(
              Arr.map(questions, (question) => titleLabel(question.title)),
              ", ",
            ),
            status: "pending",
            revision: "",
            summary: "queued",
            detail: Arr.join(
              Arr.map(questions, (question) => question.prompt),
              "\n\n",
            ),
            actions: [cancelAction],
          },
        });
      }),
    presenting: (id) =>
      transition(() => {
        options.bridge.setRequest(id);
        const row = rows.get(id);
        if (row) set(id, { ...row, item: { ...row.item, summary: "opening" } });
      }),
    settled: (id, outcome) =>
      Effect.flatMap(Clock.currentTimeMillis, (endedAt) =>
        transition(() => {
          const row = rows.get(id);
          if (!row?.cancel) return;
          set(id, {
            item: {
              ...row.item,
              endedAt,
              status: outcome === "submitted" ? "done" : outcome,
              inputTarget: undefined,
              blockedReason: undefined,
              summary: SETTLED_SUMMARIES[outcome],
              actions: [],
            },
          });
          const settled = Arr.filter([...rows.values()], (entry) => !entry.cancel);
          for (const old of settled.slice(0, Math.max(0, settled.length - 16)))
            rows.delete(old.item.id);
          publish();
        }),
      ),
    removed: (id) =>
      transition(() => {
        rows.delete(id);
        publish();
      }),
  };
  return {
    observer,
    activate: (events: ActivityEvents, sessionId: string) => {
      options.bridge.setActivity((event) => {
        if (!current()) return;
        const row = rows.get(event.id);
        if (!row?.cancel) return;
        set(event.id, {
          ...row,
          token: event.phase === "closing" ? undefined : event.token,
          item: {
            ...row.item,
            status: "needs-input",
            inputTarget: "user",
            blockedReason: undefined,
            summary: PHASE_SUMMARIES[event.phase],
            actions: event.phase === "hidden" ? [resumeAction, cancelAction] : [cancelAction],
          },
        });
      });
      registration = registerActivityProvider(events, {
        sessionId,
        providerId: "pi-ask-user",
        snapshot: () => (current() ? Arr.map([...rows.values()], (row) => row.item) : []),
        onAvailability: (available) => options.bridge.setManaged(available),
        invoke: (id, action, expected, signal) =>
          Promise.resolve().then(() => {
            const row = rows.get(id);
            if (
              signal.aborted ||
              !current() ||
              !row ||
              row.item.revision !== expected ||
              !Arr.some(row.item.actions ?? [], (item) => item.id === action)
            )
              throw new Error("Questionnaire action is no longer available.");
            if (action === "resume" && row.token !== undefined) {
              if (!options.bridge.resume(row.token))
                throw new Error("Questionnaire is no longer mounted.");
              return undefined;
            }
            if (action === "cancel" && row.cancel) return options.run(row.cancel, signal);
            throw new Error("Questionnaire action is unavailable.");
          }),
      });
      registration.publish();
    },
    dispose: () => {
      if (!live) return;
      live = false;
      options.bridge.setActivity(undefined);
      registration?.dispose();
      options.bridge.setManaged(false);
      rows.clear();
    },
  };
}

export type QuestionnaireActivityBridge = ReturnType<typeof createQuestionnaireActivity>;
