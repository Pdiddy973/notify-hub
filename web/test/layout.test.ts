import type { StyleExample } from '@notify-hub/shared';
import { describe, expect, it } from 'vitest';
import {
  cleanStyle,
  fieldRows,
  knownFields,
  layoutForEvent,
  moveItem,
  sameStyle,
} from '../src/lib/layout.js';

const example = (event: string, ...names: string[]): StyleExample => ({
  from: 'message',
  message: {
    source: 's',
    event,
    severity: 'info',
    title: 't',
    timestamp: '2026-10-09T16:20:00.000Z',
    fields: names.map((name) => ({ name, value: 'x' })),
  },
});

describe('embed layout editor', () => {
  const examples = [example('grab', 'Quality', 'Size'), example('import', 'Size', 'Audio')];

  it('collects the fields of one event or of all', () => {
    expect(knownFields(examples).map(({ name }) => name)).toEqual(['Quality', 'Size', 'Audio']);
    expect(knownFields(examples, 'import').map(({ name }) => name)).toEqual(['Size', 'Audio']);
  });

  it('lists arranged fields first, then the ones without a place', () => {
    const fields = [{ name: 'Audio', show: false }];
    const known = knownFields(examples);
    expect(fieldRows({ fields }, known)).toEqual([
      { name: 'Audio', show: false },
      { name: 'Quality', show: true },
      { name: 'Size', show: true },
    ]);
    expect(fieldRows({ fields, otherFields: false }, known)[1]).toEqual({ name: 'Quality', show: false });
  });

  it('starts the layout of an event without losing a choice', () => {
    const fields = [
      { name: 'Quality', show: true },
      { name: 'Indexer', show: false },
      { name: 'Client', show: true, label: 'App' },
      { name: 'Size', show: true },
    ];
    const shared = { footer: false, fields };
    const known = knownFields(examples, 'import');
    expect(layoutForEvent(shared, known)).toEqual({ footer: false, fields: fields.slice(1) });
    // Without an example, or with other fields hidden, leaving one out would lose a choice.
    expect(layoutForEvent(shared, [])).toEqual(shared);
    expect(layoutForEvent({ fields, otherFields: false }, known)).toEqual({ fields, otherFields: false });
  });

  it('moves an item and ignores places outside the list', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    const items = ['a', 'b'];
    expect(moveItem(items, 0, -1)).toBe(items);
    expect(moveItem(items, 1, 2)).toBe(items);
  });

  it('leaves out unset choices but keeps an empty layout of an event', () => {
    expect(
      cleanStyle({
        icon: ' ',
        colors: { info: undefined },
        layout: { title: '', footer: undefined },
        events: { grab: { fields: [{ name: 'Size', show: true, label: '' }] }, import: {} },
        severities: { grab: 'error', import: undefined },
      }),
    ).toEqual({
      events: { grab: { fields: [{ name: 'Size', show: true }] }, import: {} },
      severities: { grab: 'error' },
    });
  });

  it('compares styles by their choices', () => {
    expect(
      sameStyle({ layout: { body: false, footer: false } }, { layout: { footer: false, body: false } }),
    ).toBe(true);
    expect(sameStyle({}, { layout: { title: '' } })).toBe(true);
    expect(sameStyle({}, { events: { grab: {} } })).toBe(false);
  });
});
