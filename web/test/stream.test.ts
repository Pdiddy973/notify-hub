import { describe, expect, it } from 'vitest';
import { createLiveStream, type EventSourceLike, type StreamState } from '../src/lib/stream';

class FakeSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  readonly listeners = new Map<string, ((event: MessageEvent<string>) => void)[]>();
  addEventListener(event: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  close() {
    this.closed = true;
  }
  emit(event: string, data: string) {
    for (const listener of this.listeners.get(event) ?? []) listener({ data } as MessageEvent<string>);
  }
}

function setup() {
  const sources: FakeSource[] = [];
  let hidden = false;
  let changed = () => {};
  const stream = createLiveStream(
    () => {
      const source = new FakeSource();
      sources.push(source);
      return source;
    },
    { hidden: () => hidden, onChange: (listener) => (changed = listener) },
  );
  const setHidden = (value: boolean) => {
    hidden = value;
    changed();
  };
  return { stream, sources, setHidden };
}

describe('createLiveStream', () => {
  it('shares one connection between subscribers and closes it after the last one leaves', () => {
    const { stream, sources } = setup();
    expect(sources).toHaveLength(0);
    const rows: string[] = [];
    const progress: string[] = [];
    const stopRows = stream.subscribe('message', (data) => rows.push(data));
    const stopProgress = stream.subscribe('updates.progress', (data) => progress.push(data));
    expect(sources).toHaveLength(1);
    sources[0]!.emit('message', 'a');
    sources[0]!.emit('updates.progress', 'b');
    expect(rows).toEqual(['a']);
    expect(progress).toEqual(['b']);
    stopRows();
    expect(sources[0]!.closed).toBe(false);
    stopProgress();
    expect(sources[0]!.closed).toBe(true);
  });

  it('closes while the tab is hidden and reopens with a resume call', () => {
    const { stream, sources, setHidden } = setup();
    const states: StreamState[] = [];
    let resumed = 0;
    stream.onState((state) => states.push(state));
    stream.onResume(() => resumed++);
    const rows: string[] = [];
    stream.subscribe('message', (data) => rows.push(data));
    sources[0]!.onopen?.(new Event('open'));
    expect(resumed).toBe(0);

    setHidden(true);
    expect(sources[0]!.closed).toBe(true);
    expect(stream.state()).toBe('paused');

    setHidden(false);
    expect(sources).toHaveLength(2);
    sources[1]!.onopen?.(new Event('open'));
    expect(resumed).toBe(1);
    sources[1]!.emit('message', 'c');
    expect(rows).toEqual(['c']);
    expect(states).toEqual(['live', 'paused', 'connecting', 'live']);
  });

  it('does not open for a hidden tab or when nothing listens', () => {
    const { stream, sources, setHidden } = setup();
    setHidden(true);
    setHidden(false);
    expect(sources).toHaveLength(0);
    setHidden(true);
    stream.subscribe('message', () => {});
    expect(sources).toHaveLength(0);
    setHidden(false);
    expect(sources).toHaveLength(1);
  });
});
