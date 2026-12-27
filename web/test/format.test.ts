import { describe, expect, it } from 'vitest';
import { isHexColor, prettyBody, slugify, toHexColor } from '../src/lib/format';

describe('slugify', () => {
  it('suggests a source id from a name', () => {
    expect(slugify('Sonarr 4K')).toBe('sonarr-4k');
    expect(slugify('  Plex — Living Room!  ')).toBe('plex-living-room');
    expect(slugify('Café')).toBe('cafe');
    expect(slugify('***')).toBe('');
  });

  it('stays within 48 characters without a trailing dash', () => {
    const id = slugify(`${'a'.repeat(47)} b`);
    expect(id).toBe('a'.repeat(47));
  });
});

describe('prettyBody', () => {
  it('lays JSON out as JSON.stringify does', () => {
    for (const value of [
      { a: 1, b: [1, 'x, y: {z}', { c: null }], d: {}, e: [], f: 'say \\"hi\\" \\\\', g: [[], [{}]] },
      [],
      {},
      'text',
      5,
      [true, false, -1.5e3],
    ]) {
      const text = JSON.stringify(value, null, 2);
      expect(prettyBody(JSON.stringify(value))).toBe(text);
      expect(prettyBody(text)).toBe(text);
    }
  });

  it('keeps large numbers and repeated keys, and text that is not JSON', () => {
    expect(prettyBody('{"id":123456789012345678,"a":1.0,"a":2}')).toBe(
      '{\n  "id": 123456789012345678,\n  "a": 1.0,\n  "a": 2\n}',
    );
    expect(prettyBody('{not json')).toBe('{not json');
  });
});

describe('hex colors', () => {
  it('reads a code with or without the #, and refuses unfinished ones', () => {
    expect(toHexColor(' FF8800 ')).toBe('#ff8800');
    expect(['#ff8800', 'FF8800'].every(isHexColor)).toBe(true);
    expect(['', '#ff88', 'orange', '#gg0000'].some(isHexColor)).toBe(false);
  });
});
