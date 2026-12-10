import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type { RunRecord } from "./internal.ts";
import { isActiveRunState } from "./model.ts";
import { countLabel } from "pi-cosmic-core/display";
import * as Str from "effect/String";
import { safeTextPrefix } from "pi-cosmic-core/text";
import {
  MAX_NOTICE_PEERS,
  noticeFact,
  noticeName,
  type PeerNoticeDetails,
} from "../ui/notice-details.ts";
import { runStateLabel } from "../ui/run-state.ts";

const isSharedCheckoutWriter = (record: RunRecord): boolean =>
  record.view.writeIntent === "writer" && record.view.workspaceId === undefined;

const ownershipSummary = (record: RunRecord): string =>
  record.view.writeIntent === "writer"
    ? record.view.workspaceId !== undefined
      ? "isolated writer"
      : "shared-checkout writer"
    : "read-only";

/** A run's role as people read it, as its facts name it elsewhere: `shared checkout writer`. */
const ownershipLabel = (record: RunRecord): string =>
  record.view.writeIntent === "writer"
    ? record.view.workspaceId !== undefined
      ? "worktree writer"
      : "shared checkout writer"
    : "read-only";

/**
 * The other active runs in the run's working directory whose work can affect its own or be
 * affected by it, in record order: every one for a shared-checkout writer, and only
 * shared-checkout writers for anyone else, since read-only runs and isolated writers can't change
 * each other's files.
 */
const relevantPeers = (
  records: ReadonlyMap<string, RunRecord>,
  self: RunRecord,
): ReadonlyArray<RunRecord> =>
  Arr.filter(
    [...records.values()],
    (record) =>
      record !== self &&
      record.view.cwd === self.view.cwd &&
      isActiveRunState(record.view.state) &&
      (isSharedCheckoutWriter(self) || isSharedCheckoutWriter(record)),
  );

const SHARED_CHECKOUT_RULES =
  "Shared-checkout writers coordinate by task scope: never edit files that belong to a peer's task. Before work that could overlap a running peer's task, agree on it with that peer through agent_send, and tell peers about changes they depend on. Ask the parent if you can't agree.";

const UNAVAILABLE_NOTICE =
  "Your current ownership record is unavailable; contact the parent before modifying files.";

const peerLine = (record: RunRecord): string =>
  `- ${record.launch.name} (${record.view.id}): ${ownershipSummary(record)}; task: ${safeTextPrefix(record.view.task, 160)}`;

interface PeerNotice {
  readonly text: string;
  /** A run that isn't a shared-checkout writer and has no such peer needn't hear about peers. */
  readonly relevant: boolean;
  readonly peers: ReadonlyArray<RunRecord>;
}

/**
 * The run's workspace-coordination notice. Peer states are left out, so a peer that only starts,
 * waits, or pauses doesn't change it; who shares the directory and with what task does.
 */
const peerNotice = (records: ReadonlyMap<string, RunRecord>, self: RunRecord): PeerNotice => {
  const peers = relevantPeers(records, self);
  const selfLine = `Your current ownership summary: ${ownershipSummary(self)}.`;
  const lines = Arr.map(peers, peerLine);
  if (isSharedCheckoutWriter(self))
    return {
      relevant: true,
      peers,
      text:
        lines.length === 0
          ? `${selfLine}\n\nYou are currently the only active subagent in this workspace.`
          : Arr.join(
              [
                selfLine,
                "",
                `You share this working directory with ${countLabel(lines.length, "other active subagent")}:`,
                "",
                ...lines,
                "",
                SHARED_CHECKOUT_RULES,
              ],
              "\n",
            ),
    };
  return {
    relevant: lines.length > 0,
    peers,
    text:
      lines.length === 0
        ? `${selfLine}\n\nNo shared-checkout writer is active in this working directory now.`
        : Arr.join(
            [
              selfLine,
              "",
              `${countLabel(lines.length, "shared-checkout writer")} also ${lines.length === 1 ? "works" : "work"} in this working directory, so files there may change while you work:`,
              "",
              ...lines,
            ],
            "\n",
          ),
  };
};

/**
 * The coordination notice for a run's task prompt, or `undefined` when the run needn't hear about
 * peers. It is recorded as the notice the run received, so a peer notice repeats it only once it
 * changes.
 */
export const peerNoticeText = (
  records: ReadonlyMap<string, RunRecord>,
  selfId: string,
): string | undefined => {
  const self = records.get(selfId);
  if (!self) return UNAVAILABLE_NOTICE;
  const notice = peerNotice(records, self);
  const text = notice.relevant ? notice.text : undefined;
  self.peerNotice = text;
  return text;
};

/** The peer notice's display receipt: the run's own role and each peer the notice names. */
const peerNoticeDetails = (
  self: RunRecord,
  peers: ReadonlyArray<RunRecord>,
): PeerNoticeDetails => ({
  version: 1,
  kind: "peers",
  ownership: ownershipLabel(self),
  peers: Arr.map(peers.slice(0, MAX_NOTICE_PEERS), (record) => ({
    id: record.view.id,
    name: noticeName(record.launch.name),
    ownership: ownershipLabel(record),
    state: runStateLabel(record.view.state),
    ...(Str.trim(record.view.task) && {
      task: noticeFact(safeTextPrefix(record.view.task, 160)),
    }),
  })),
  total: peers.length,
});

/**
 * Notifies each active run whose coordination notice changed since it last received one. A run
 * that never needed one isn't told it still doesn't; one that was told about a writer hears when
 * none is left.
 */
export const peerNotifier = (records: ReadonlyMap<string, RunRecord>): Effect.Effect<void> =>
  Effect.suspend(() => {
    const due = Arr.flatMap([...records.values()], (record) => {
      const process = record.process;
      if (!process || !isActiveRunState(record.view.state)) return [];
      const notice = peerNotice(records, record);
      const previous = record.peerNotice;
      if (notice.text === previous || (!notice.relevant && previous === undefined)) return [];
      record.peerNotice = notice.text;
      return [{ record, process, notice, previous }];
    });
    return Effect.forEach(
      due,
      ({ record, process, notice, previous }) =>
        process.controls.notifyPeers(notice.text, peerNoticeDetails(record, notice.peers)).pipe(
          Effect.timeout("1 second"),
          // A notice that may not have arrived is due again at the next pass.
          Effect.onError(() =>
            Effect.sync(() => {
              if (record.peerNotice === notice.text) record.peerNotice = previous;
            }),
          ),
          Effect.ignore,
        ),
      { concurrency: 8, discard: true },
    );
  });
