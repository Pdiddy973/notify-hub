import type { MessageSummary } from '@notify-hub/shared';
import { useEffect, useRef, useState } from 'react';

export type StreamState = 'connecting' | 'live' | 'reconnecting' | 'paused';

export interface EventSourceLike {
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(event: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
}

export interface Visibility {
  hidden(): boolean;
  onChange(listener: () => void): void;
}

export interface LiveStream {
  // Calls the handler with each event of that name; returns the unsubscribe function.
  subscribe(event: string, handler: (data: string) => void): () => void;
  // Calls the listener with each state change; returns the unsubscribe function.
  onState(listener: (state: StreamState) => void): () => void;
  // Calls the listener when the stream reopens after the tab was hidden, since events
  // sent while it was closed were missed.
  onResume(listener: () => void): () => void;
  state(): StreamState;
}

// One connection to /api/stream per tab, shared by every page that listens. Browsers allow
// only six connections per host over HTTP/1.1, so the stream opens only while something
// listens and the tab is visible.
export function createLiveStream(connect: () => EventSourceLike, visibility: Visibility): LiveStream {
  const handlers = new Map<string, Set<(data: string) => void>>();
  const stateListeners = new Set<(state: StreamState) => void>();
  const resumeListeners = new Set<() => void>();
  let source: EventSourceLike | undefined;
  let attached = new Set<string>();
  let current: StreamState = 'connecting';
  let pausedWhileListening = false;

  const setState = (next: StreamState) => {
    if (next === current) return;
    current = next;
    for (const listener of stateListeners) listener(next);
  };

  const listening = () => [...handlers.values()].some((set) => set.size > 0);

  const attach = (event: string) => {
    if (!source || attached.has(event)) return;
    attached.add(event);
    source.addEventListener(event, (message) => {
      for (const handler of handlers.get(event) ?? []) handler(message.data);
    });
  };

  const open = () => {
    if (source) return;
    const resuming = pausedWhileListening;
    pausedWhileListening = false;
    source = connect();
    attached = new Set();
    setState('connecting');
    source.onopen = () => {
      setState('live');
      if (resuming) for (const listener of resumeListeners) listener();
    };
    source.onerror = () => setState('reconnecting');
    for (const event of handlers.keys()) attach(event);
  };

  const close = () => {
    source?.close();
    source = undefined;
  };

  const update = () => {
    if (!listening()) return close();
    if (visibility.hidden()) {
      if (source) pausedWhileListening = true;
      close();
      setState('paused');
      return;
    }
    open();
  };

  visibility.onChange(update);

  return {
    subscribe(event, handler) {
      let set = handlers.get(event);
      if (!set) handlers.set(event, (set = new Set()));
      set.add(handler);
      attach(event);
      update();
      return () => {
        set.delete(handler);
        update();
      };
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onResume(listener) {
      resumeListeners.add(listener);
      return () => resumeListeners.delete(listener);
    },
    state: () => current,
  };
}

let shared: LiveStream | undefined;

function liveStream(): LiveStream {
  shared ??= createLiveStream(() => new EventSource('/api/stream'), {
    hidden: () => document.visibilityState === 'hidden',
    onChange: (listener) => document.addEventListener('visibilitychange', listener),
  });
  return shared;
}

// Calls the handler with the parsed data of each event of that name from the shared stream.
export function useStreamEvent<T>(event: string, handler: (data: T) => void): StreamState {
  const stream = liveStream();
  const [state, setState] = useState<StreamState>(stream.state());
  const latest = useRef(handler);
  latest.current = handler;

  useEffect(() => {
    const stopState = stream.onState(setState);
    const unsubscribe = stream.subscribe(event, (data) => latest.current(JSON.parse(data) as T));
    setState(stream.state());
    return () => {
      unsubscribe();
      stopState();
    };
  }, [stream, event]);

  return state;
}

// Calls the listener when the shared stream reopens after the tab was hidden.
export function useStreamResume(listener: () => void) {
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => liveStream().onResume(() => latest.current()), []);
}

// Subscribes to new and changed log rows.
export function useMessageStream(onRow: (row: MessageSummary) => void): StreamState {
  return useStreamEvent<MessageSummary>('message', onRow);
}
