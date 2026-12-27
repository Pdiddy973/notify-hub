import type { RouteInfo } from '@notify-hub/shared';
import { describe, expect, it } from 'vitest';
import {
  followsPlan,
  planRules,
  readEvents,
  readPlan,
  turnOn,
  writeEvents,
  type Target,
} from '../src/lib/routing.js';

let nextId = 1;
const rule = (changes: Partial<RouteInfo> = {}): RouteInfo => {
  const id = nextId++;
  return {
    id,
    name: '',
    sourceId: 'tv',
    priority: id,
    conditions: {},
    action: 'send',
    channelId: 'A',
    mentions: [],
    enabled: true,
    continueMatching: false,
    ...changes,
  };
};
const to = (...ids: string[]): Target => ({
  action: 'send',
  channels: ids.map((channelId) => ({ channelId, mentions: [] })),
  more: false,
});
const none = new Set<number>();
const events = (...names: string[]) => ({ conditions: { events: names } });

describe('routing by source', () => {
  it('reads a channel per event, several channels, and drops', () => {
    const plan = readPlan(
      [
        rule({ ...events('Grab', 'import'), continueMatching: true }),
        rule({ ...events('import'), channelId: 'B' }),
        rule({ ...events('rename'), action: 'drop', channelId: null }),
        rule({ channelId: 'C' }),
        rule({ sourceId: 'other', channelId: 'X' }),
        rule({ sourceId: null, channelId: 'Y' }),
      ],
      'tv',
    );
    expect(plan.events.get('grab')).toEqual({ ...to('A'), more: true });
    expect(plan.events.get('import')).toEqual(to('A', 'B'));
    expect(plan.events.get('rename')).toEqual({ action: 'drop' });
    expect(plan.others).toEqual(to('C'));
    expect(plan.exceptions).toEqual([]);
  });

  it('keeps rules with other conditions, and rules that are off, as exceptions', () => {
    const special = rule({ conditions: { events: ['grab'], field: { name: 'Quality', contains: '4K' } } });
    const off = rule({ enabled: false });
    const plan = readPlan([special, off, rule()], 'tv');
    expect(plan.exceptions.map(({ id }) => id)).toEqual([special.id, off.id]);
    expect(planRules(plan, [special, off], 'tv', none).rules.slice(0, 2)).toMatchObject([
      { id: special.id, conditions: special.conditions },
      { id: off.id, enabled: false },
    ]);
  });

  it('shares rules between events with the same target, and reads them back the same', () => {
    const plan = {
      exceptions: [],
      events: new Map<string, Target>([
        ['grab', to('A')],
        ['import', to('A', 'B')],
        ['upgrade', to('A', 'B')],
        ['rename', { action: 'drop' }],
        ['health', { ...to('B'), more: true }],
      ]),
      others: to('C'),
    };
    const { rules } = planRules(plan, [], 'tv', none);
    expect(rules).toHaveLength(6);
    const saved = rules.map((built) => rule(built as Partial<RouteInfo>));
    expect(readPlan(saved, 'tv')).toEqual(plan);
    expect(followsPlan(saved, 'tv')).toBe(true);
  });

  it('keeps the id and name of a rule that stays', () => {
    const grab = rule({ ...events('grab', 'import'), name: 'Downloads' });
    const rest = rule({ channelId: 'C' });
    const rules = [grab, rest];
    const plan = readPlan(rules, 'tv');
    plan.events.set('import', to('B'));
    const request = planRules(plan, rules, 'tv', none);
    expect(request.seen).toEqual(rules);
    expect(request.rules).toMatchObject([
      { id: grab.id, name: 'Downloads', conditions: { events: ['grab'] } },
      { channelId: 'B', conditions: { events: ['import'] } },
      { id: rest.id, channelId: 'C' },
    ]);
    expect(request.rules[1]).not.toHaveProperty('id');
  });

  it('splits more events than one rule can hold', () => {
    const many = Array.from({ length: 60 }, (_, i) => [`e${i}`, to('A')] as const);
    const { rules } = planRules({ exceptions: [], events: new Map(many) }, [], 'tv', none);
    expect(rules.map(({ conditions }) => conditions!.events!.length)).toEqual([50, 10]);
  });

  it('notices rules that are checked in another order', () => {
    const own = rule(events('grab'));
    const all = rule();
    expect(followsPlan([own, all], 'tv')).toBe(true);
    expect(followsPlan([all, own], 'tv')).toBe(false);
    expect(followsPlan([own, rule({ sourceId: null }), all], 'tv')).toBe(false);
    expect(followsPlan([own, rule({ sourceId: null, enabled: false }), all], 'tv')).toBe(true);
  });

  describe('with a muted rule', () => {
    const changed = (rules: RouteInfo[], muted: RouteInfo, event: string, target: Target) => {
      const plan = readPlan(rules, 'tv');
      plan.events.set(event, target);
      return planRules(plan, rules, 'tv', new Set([muted.id])).rules;
    };

    it('does not mute an event that gets the same channel', () => {
      const grab = rule(events('grab'));
      const saved = changed([grab], grab, 'import', to('A'));
      expect(saved).toHaveLength(2);
      expect(saved).toContainEqual(expect.objectContaining({ id: grab.id, ...events('grab') }));
      expect(saved.find(({ id }) => id === undefined)).toMatchObject(events('import'));
    });

    it('keeps the mute when an unrelated event changes', () => {
      const open = rule(events('import'));
      const grab = rule(events('grab'));
      const saved = changed([open, grab], grab, 'rename', { action: 'drop' });
      expect(saved).toContainEqual(expect.objectContaining({ id: open.id, ...events('import') }));
      expect(saved).toContainEqual(expect.objectContaining({ id: grab.id, ...events('grab') }));
    });

    it('stays with the event that moves, or with the ones that stay', () => {
      const grab = rule(events('grab'));
      expect(changed([grab], grab, 'grab', to('B'))).toMatchObject([{ id: grab.id, channelId: 'B' }]);
      const both = rule(events('grab', 'import'));
      const saved = changed([both], both, 'grab', to('B'));
      expect(saved.find(({ channelId }) => channelId === 'A')?.id).toBe(both.id);
      expect(saved.find(({ channelId }) => channelId === 'B')).not.toHaveProperty('id');
    });

    it('mutes both rules when one that is muted splits', () => {
      const both = rule(events('grab', 'import'));
      const saved = changed([both], both, 'grab', to('A', 'B'));
      expect(saved).toMatchObject([
        { id: both.id, channelId: 'A', ...events('grab') },
        { channelId: 'B', ...events('grab') },
        { channelId: 'A', ...events('import'), mutesFrom: both.id },
      ]);
      expect(saved[1]).not.toHaveProperty('mutesFrom');
    });

    it('does not mute a channel that is added', () => {
      const grab = rule(events('grab'));
      const saved = changed([grab], grab, 'grab', to('A', 'B'));
      expect(saved[0]).toMatchObject({ id: grab.id, channelId: 'A' });
      expect(saved[1]).not.toHaveProperty('id');
    });
  });

  it('reads event names back as they were written, also with commas and quotes', () => {
    for (const names of [
      ['a'],
      ['a', 'b c'],
      ['done, with warnings', 'b'],
      ['say "hi"', 'x'],
      [' a ', '"'],
    ]) {
      expect(readEvents(writeEvents(names))).toEqual(names);
    }
    expect(writeEvents(['a', 'b'])).toBe('a, b');
    expect(readEvents(' a ,, b,')).toEqual(['a', 'b']);
    expect(readEvents('a "b" c, "d')).toEqual(['a "b" c', '"d']);
    expect(readEvents('')).toEqual([]);
  });

  it('turns a rule by event back on as a choice, unless one is in the way', () => {
    const off = rule({ enabled: false, channelId: 'C' });
    const rules = [off, rule(events('grab'))];
    const plan = readPlan(rules, 'tv');
    const next = turnOn(plan, off);
    if (typeof next === 'string') throw new Error(next);
    expect(next).toMatchObject({ exceptions: [], others: to('C') });
    expect(planRules(next, rules, 'tv', new Set([off.id])).rules).toMatchObject([
      { channelId: 'A', ...events('grab') },
      { id: off.id, channelId: 'C' },
    ]);
    expect(turnOn(next, rule({ enabled: false }))).toContain('Other events');
    expect(turnOn(next, rule({ enabled: false, ...events('Grab') }))).toContain('grab');
  });
});
