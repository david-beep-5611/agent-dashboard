import type { WsMessage } from '@agent-monitor/shared';

// A minimal structural view of the browser WebSocket (or any test fake). The
// handlers are loose on purpose: `openLiveConnection` only ever reads `event.data`
// on messages and otherwise ignores the event payload, so it does not depend on
// the DOM's `Event`/`MessageEvent` types.
export interface WsLike {
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

// The two timers are injected so the module stays pure (no `window`, no
// `import.meta`) and can be driven with fake timers in unit tests.
export interface WsDeps {
  create(url: string): WsLike;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

// Opens a live WebSocket and keeps it up, mirroring `connectWs`'s behaviour:
// report open/close/error, deliver parsed JSON frames (ignoring malformed ones)
// and retry after `retryMs` on close. The returned cleanup is the important part:
// once it has run, no handler of any socket this call ever created may call
// `onStatus` or `onMessage` again, no retry may be scheduled or fire, and events
// from a socket that is no longer the current one are ignored. This makes the
// mount -> cleanup -> mount dance of React StrictMode safe: a late `close` from
// the first, already-cleaned-up socket can no longer report "offline".
export function openLiveConnection(
  url: string,
  deps: WsDeps,
  onMessage: (message: WsMessage) => void,
  onStatus: (connected: boolean) => void,
  retryMs = 1500
): () => void {
  let cleanedUp = false;
  let current: WsLike | undefined;
  let retry: number | undefined;

  const connect = () => {
    if (cleanedUp) return;
    retry = undefined;
    const socket = deps.create(url);
    current = socket;

    socket.onopen = () => {
      if (cleanedUp || current !== socket) return;
      onStatus(true);
    };

    socket.onclose = () => {
      if (cleanedUp || current !== socket) return;
      onStatus(false);
      if (cleanedUp || current !== socket) return;
      retry = deps.setTimeout(connect, retryMs);
    };

    socket.onerror = () => {
      if (cleanedUp || current !== socket) return;
      onStatus(false);
    };

    socket.onmessage = (event) => {
      if (cleanedUp || current !== socket) return;
      try {
        onMessage(JSON.parse(event.data as string) as WsMessage);
      } catch {
        // Ignore malformed frames and keep the live connection open.
      }
    };
  };

  connect();

  return () => {
    cleanedUp = true;
    if (retry !== undefined) {
      deps.clearTimeout(retry);
      retry = undefined;
    }
    current?.close();
    current = undefined;
  };
}
