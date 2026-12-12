import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import * as Protocol from "../protocol/protocol.ts";

interface CosmicFooterClient {
  readonly installed: boolean;
  readonly active: boolean;
  readonly isVisible: (id: string) => boolean;
  readonly query: () => boolean;
  readonly onHostStateChange: (listener: (state: Protocol.CosmicUiHostState) => void) => () => void;
  readonly upsert: (contribution: Protocol.CosmicFooterContribution) => void;
  readonly remove: (id: string) => void;
  readonly shutdown: () => void;
}

const noop = () => undefined;

export function createCosmicFooterClient(events: ExtensionAPI["events"] | undefined, owner: string): CosmicFooterClient {
  let host: Protocol.CosmicUiHostState | undefined;
  const emit = (name: string, value: Protocol.CosmicUiHostQuery | Protocol.CosmicFooterUpsertEvent | Protocol.CosmicFooterRemoveEvent) =>
    invokeHostCallback(() => events?.emit(name, value), undefined);
  const active = () => host?.active ?? false;
  return {
    get installed() {
      return host !== undefined;
    },
    get active() {
      return active();
    },
    isVisible: (id) => (host?.ready ?? true) && !(host?.hidden.includes(id) ?? false),
    query() {
      host = undefined;
      emit(Protocol.COSMIC_UI_HOST_QUERY, {
        version: Protocol.COSMIC_UI_PROTOCOL_VERSION,
        respond: (state) => {
          host = Protocol.normalizeCosmicUiHostStateEvent({ version: Protocol.COSMIC_UI_PROTOCOL_VERSION, ...state }) ?? host;
        },
      });
      return active();
    },
    onHostStateChange: (listener) =>
      invokeHostCallback(
        () =>
          events?.on(Protocol.COSMIC_UI_HOST_STATE, (data) => {
            const event = Protocol.normalizeCosmicUiHostStateEvent(data);
            if (!event) return;
            host = event;
            invokeHostCallback(() => listener(Object.freeze({ active: event.active, ready: event.ready, hidden: event.hidden })), undefined);
          }) ?? noop,
        noop,
      ),
    upsert(contribution) {
      if (host) emit(Protocol.COSMIC_UI_FOOTER_UPSERT, { version: Protocol.COSMIC_UI_PROTOCOL_VERSION, owner, contribution });
    },
    remove(id) {
      if (host) emit(Protocol.COSMIC_UI_FOOTER_REMOVE, { version: Protocol.COSMIC_UI_PROTOCOL_VERSION, owner, id });
    },
    shutdown() {
      const removeOwner = host !== undefined;
      host = undefined;
      if (removeOwner) emit(Protocol.COSMIC_UI_FOOTER_REMOVE, { version: Protocol.COSMIC_UI_PROTOCOL_VERSION, owner });
    },
  };
}

interface HostStateWatch {
  readonly start: () => void;
  readonly stop: () => void;
}

export function createHostStateWatch(
  client: Pick<CosmicFooterClient, "onHostStateChange">,
  listener: (state: Protocol.CosmicUiHostState) => void,
): HostStateWatch {
  let unsubscribe: (() => void) | undefined;
  return {
    start: () => {
      unsubscribe ??= client.onHostStateChange(listener);
    },
    stop: () => {
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
}
