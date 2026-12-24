import { describe, expect, it } from 'vitest';
import { isHexColor, slugify, toHexColor } from '../src/lib/format';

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

describe('hex colors', () => {
  it('reads a code with or without the #, and refuses unfinished ones', () => {
    expect(toHexColor(' FF8800 ')).toBe('#ff8800');
    expect(['#ff8800', 'FF8800'].every(isHexColor)).toBe(true);
    expect(['', '#ff88', 'orange', '#gg0000'].some(isHexColor)).toBe(false);
  });
});
