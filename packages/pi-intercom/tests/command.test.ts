import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  deferredPromise,
  extensionContextFixture,
  recordingExtensionHost,
} from "pi-cosmic-core/testing";
import { describe, expect, it, vi } from "vitest";
import { listReport, registerIntercomCommand } from "../src/command.ts";
import { contractEnvelope, SESSION_TOOL, type SessionListContract } from "../src/tools/contract.ts";

const listing = (names: ReadonlyArray<string>): SessionListContract => ({
  ...contractEnvelope,
  tool: SESSION_TOOL.list,
  sessions: Arr.map(names, (name, index) => ({
    sessionId: `01a19957-0000-7000-8000-00000000000${index}`,
    name,
    cwd: `/work/${index}`,
    state: "idle",
    duplicate: false,
  })),
  omitted: 0,
});

const LONG_NAME = "checkout redesign review for the acme platform team and billing";

it.each(["result", "failure"])("drops a late list %s after replacement", (outcome) => {
  const host = recordingExtensionHost();
  const notify = vi.fn();
  const pending = deferredPromise<SessionListContract>();
  let generation = 1;
  registerIntercomCommand(host.pi, {
    isActive: () => true,
    captureAuthority: () => {
      const original = generation;
      return () => original === generation;
    },
    list: () => pending.promise,
    receiving: () => true,
    setReceiving: () => {},
  });
  const command = host.commands.get("intercom");
  if (!command) throw new Error("Missing intercom command");
  const done = command.handler("list", extensionContextFixture({ ui: { notify } }));

  generation++;
  if (outcome === "result") pending.resolve(listing(["web"]));
  else pending.reject(new Error("Listing interrupted"));
  return Promise.resolve(done).then(() => expect(notify).not.toHaveBeenCalled());
});

describe("/intercom list example", () => {
  const mentions = (names: ReadonlyArray<string>, word: string) =>
    Str.split(listReport(listing(names)), word).length - 1;

  it("names a listed session the user could type", () => {
    // Once in the list and once in the example.
    expect(mentions([LONG_NAME, "web work"], "web work")).toBe(2);
  });

  it.each([
    { state: "idle", duplicate: true },
    { state: "busy", duplicate: true },
    { state: "unavailable", duplicate: false },
    { state: "unresponsive", duplicate: false },
    { state: "unreachable", duplicate: false },
  ] as const)("never recommends $state sessions with duplicate=$duplicate", (status) => {
    const result = listing(["api"]);
    const sessions = Arr.map(result.sessions, (session) => ({ ...session, ...status }));
    const report = listReport({ ...result, sessions });
    expect(report).toContain("api");
    expect(report).not.toMatch(/ask|message/iu);

    const busy = Arr.map(listing(["frontend"]).sessions, (session) => ({
      ...session,
      sessionId: "other",
      state: "busy" as const,
    }));
    const mixed = listReport({ ...result, sessions: [...sessions, ...busy] });
    expect(Str.split(mixed, "frontend").length - 1).toBe(2);
    expect(Str.split(mixed, "api").length - 1).toBe(1);
  });

  it("names no session rather than inventing one when no name fits", () => {
    // A name the list cuts appears only there, and the example makes up no session instead.
    expect(mentions([LONG_NAME], "checkout")).toBe(1);
    expect(mentions([LONG_NAME], "web")).toBe(0);
    expect(mentions([LONG_NAME, `${LONG_NAME} follow-up`], "checkout")).toBe(2);
  });
});
