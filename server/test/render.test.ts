import type { EmbedLayout, SourceStyle, StandardMessage } from '@notify-hub/shared';
import { describe, expect, it } from 'vitest';
import { embedLength, embedLimits, renderEmbed, severityColors } from '../src/core/index.js';

const base: StandardMessage = {
  source: 'sonarr-main',
  event: 'download',
  severity: 'success',
  title: 'Episode downloaded',
  timestamp: '2026-10-09T16:20:00.000Z',
};
const render = (message: Partial<StandardMessage>) =>
  renderEmbed({ ...base, ...message }, { sourceName: 'Sonarr' });

describe('renderEmbed', () => {
  it('lays out author, title, color, footer, and timestamp', () => {
    expect(render({ body: 'Show S02E05', url: 'https://sonarr.local/series/x' })).toEqual({
      author: { name: 'Sonarr' },
      title: 'Episode downloaded',
      description: 'Show S02E05',
      url: 'https://sonarr.local/series/x',
      color: severityColors.success,
      footer: { text: 'download' },
      timestamp: '2026-10-09T16:20:00.000Z',
    });
  });

  it('sends an icon only when Discord could load it', () => {
    const author = (icon: string) => renderEmbed(base, { sourceName: 'Sonarr', icon }).author;
    const icon = 'https://cdn.example.com/icon.png';
    expect(author(icon)).toEqual({ name: 'Sonarr', icon_url: icon });
    for (const bad of ['http://cdn.example.com/icon.png', 'https://nas/icon.png', 'tv', '']) {
      expect(author(bad)).toEqual({ name: 'Sonarr' });
    }
  });

  it.each(Object.entries(severityColors))('colors %s messages', (severity, color) => {
    expect(render({ severity: severity as StandardMessage['severity'] }).color).toBe(color);
  });

  it('truncates long text with an ellipsis', () => {
    const embed = render({
      title: 't'.repeat(300),
      body: 'b'.repeat(5000),
      fields: [{ name: 'n'.repeat(300), value: 'v'.repeat(2000) }],
    });
    expect(embed.title).toHaveLength(embedLimits.title);
    expect(embed.title?.endsWith('…')).toBe(true);
    expect(embed.description).toHaveLength(embedLimits.description);
    expect(embed.fields?.[0]?.name).toHaveLength(embedLimits.fieldName);
    expect(embed.fields?.[0]?.value).toHaveLength(embedLimits.fieldValue);
  });

  it('keeps at most 25 fields and fills empty names and values', () => {
    const fields = Array.from({ length: 30 }, (_, i) => ({
      name: `f${i}`,
      value: i === 0 ? '' : 'x',
      inline: true,
    }));
    const embed = render({ fields });
    expect(embed.fields).toHaveLength(embedLimits.fields);
    expect(embed.fields?.[0]).toEqual({ name: 'f0', value: '\u200b', inline: true });
  });

  it('fills a title, name, or value that is only white space, and leaves out such a body', () => {
    const embed = render({ title: ' ', body: '\n', fields: [{ name: '\t', value: '\n' }] });
    expect(embed.title).toBe('\u200b');
    expect(embed.description).toBeUndefined();
    expect(embed.fields).toEqual([{ name: '\u200b', value: '\u200b' }]);
  });

  it('keeps the whole embed within 6000 characters by dropping fields, then shortening the body', () => {
    const fields = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, value: 'v'.repeat(1000) }));
    const withFields = render({ body: 'b'.repeat(2000), fields });
    expect(embedLength(withFields)).toBeLessThanOrEqual(embedLimits.total);
    expect(withFields.description).toHaveLength(2000);
    expect(withFields.fields!.length).toBeLessThan(10);

    const longBody = render({
      title: 't'.repeat(256),
      body: 'b'.repeat(4096),
      fields: [
        { name: 'n', value: 'v'.repeat(1024) },
        { name: 'm', value: 'w'.repeat(1024) },
      ],
    });
    expect(embedLength(longBody)).toBeLessThanOrEqual(embedLimits.total);
  });

  describe('with a style', () => {
    const fields = [
      { name: 'Quality', value: '1080p', inline: true },
      { name: 'Size', value: '2 GB', inline: true },
      { name: 'Indexer', value: 'Example', inline: true },
    ];
    const full = {
      ...base,
      body: 'Text',
      url: 'https://a.example.com/x',
      imageUrl: 'https://a.example.com/p.jpg',
      fields,
    };
    const styled = (style: SourceStyle, message: StandardMessage = full) =>
      renderEmbed(message, { sourceName: 'Sonarr', colors: { success: '#000001' }, style });
    const names = (layout: EmbedLayout) => styled({ layout }).fields?.map(({ name }) => name);

    it('orders, renames, and hides fields, and keeps new ones at the end', () => {
      const layout: EmbedLayout = {
        fields: [
          { name: 'Indexer', show: true, label: 'From', inline: false },
          { name: 'Gone', show: true },
          { name: 'Quality', show: false },
        ],
      };
      expect(styled({ layout }).fields).toEqual([
        { name: 'From', value: 'Example', inline: false },
        { name: 'Size', value: '2 GB', inline: true },
      ]);
      expect(names({ ...layout, otherFields: false })).toEqual(['From']);
      expect(names({ otherFields: false })).toBeUndefined();
    });

    it('turns every other part off, but never the title', () => {
      const off = { author: false, link: false, body: false, footer: false, timestamp: false };
      expect(styled({ layout: { ...off, image: 'off', otherFields: false } })).toEqual({
        title: base.title,
        color: 1,
      });
    });

    it('shows the image large or as a thumbnail', () => {
      expect(styled({ layout: { image: 'thumbnail' } })).toMatchObject({ thumbnail: { url: full.imageUrl } });
      expect(styled({ layout: { image: 'thumbnail' } }).image).toBeUndefined();
      expect(styled({}).image).toEqual({ url: full.imageUrl });
    });

    it('fills the title, and falls back to the message title when nothing is left', () => {
      const title = (template: string) => styled({ layout: { title: template } }).title;
      expect(title('{{source}} {{ event }}: {{title}} [{{quality}}]')).toBe(
        'Sonarr download: Episode downloaded [1080p]',
      );
      expect(title('{{nope}} ')).toBe(base.title);
      expect(title('{{title')).toBe('{{title');
      expect(title('{{title}}'.repeat(28))).toHaveLength(embedLimits.title);
    });

    it('prefers the source color and icon over the adapter ones', () => {
      expect(styled({}).color).toBe(1);
      expect(styled({ colors: { success: '#0000ff' } }).color).toBe(255);
      expect(styled({ colors: { success: '#0000ff' }, layout: { color: '#000002' } }).color).toBe(2);
      const icon = 'https://cdn.example.com/own.png';
      expect(
        renderEmbed(base, { sourceName: 'S', icon: 'https://cdn.example.com/a.png', style: { icon } }).author,
      ).toEqual({ name: 'S', icon_url: icon });
    });

    it('uses the layout of the event, and never one for adapter errors', () => {
      const style: SourceStyle = { layout: { footer: false }, events: { download: { body: false } } };
      expect(styled(style)).toMatchObject({ footer: { text: 'download' } });
      expect(styled(style).description).toBeUndefined();
      expect(styled(style, { ...full, event: 'other' }).footer).toBeUndefined();
      expect(styled(style, { ...full, event: 'constructor' }).footer).toBeUndefined();
      const failed = styled({ layout: { body: false } }, { ...full, event: 'adapter-error' });
      expect(failed.description).toBe('Text');
    });
  });

  it('drops URLs Discord would reject', () => {
    const embed = render({ url: 'not a url', imageUrl: 'ftp://host/poster.jpg' });
    expect(embed.url).toBeUndefined();
    expect(embed.image).toBeUndefined();
    expect(render({ imageUrl: 'https://img.local/p.jpg' }).image).toEqual({ url: 'https://img.local/p.jpg' });
  });

  it('leaves out addresses Discord refuses, so the message is still posted', () => {
    for (const bad of ['http://sonarr:8989/series/x', 'http://localhost/x', 'ftp://a.example.com/x']) {
      const embed = render({ url: bad, imageUrl: bad });
      expect(embed.url, bad).toBeUndefined();
      expect(embed.image, bad).toBeUndefined();
    }
    expect(render({ url: 'http://10.0.0.5:8989/x' }).url).toBe('http://10.0.0.5:8989/x');
  });
});
