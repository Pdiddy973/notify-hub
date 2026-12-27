import type { Embed, MessageField, Severity, StandardMessage } from './message.js';
import { layoutFor, type EmbedLayout, type SeverityColorChoices, type SourceStyle } from './style.js';

export const severityColors: Record<Severity, number> = {
  info: 0x3498db,
  success: 0x2ecc71,
  warning: 0xf1c40f,
  error: 0xe74c3c,
  debug: 0x95a5a6,
};

// Discord embed limits, in characters.
export const embedLimits = {
  author: 256,
  title: 256,
  description: 4096,
  fields: 25,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  total: 6000,
};

const ELLIPSIS = '…';
// Discord rejects empty field names and values.
const BLANK = '\u200b';

export function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - ELLIPSIS.length) + ELLIPSIS : text;
}

// Keeps only absolute http(s) URLs, which are the only ones Discord accepts.
function safeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// Discord refuses the whole message when an address has a host name without a dot, such as
// http://sonarr:8989, so such an address is left out.
function embedUrl(value: string | undefined): string | undefined {
  const url = safeUrl(value);
  return url && new URL(url).hostname.includes('.') ? url : undefined;
}

// Discord trims text and refuses the whole message when a required one is then empty.
const visible = (text: string) => (text.trim() ? text : BLANK);

function renderField(field: MessageField): MessageField {
  return {
    name: truncate(visible(field.name), embedLimits.fieldName),
    value: truncate(visible(field.value), embedLimits.fieldValue),
    ...(field.inline === undefined ? {} : { inline: field.inline }),
  };
}

export function embedLength(embed: Embed): number {
  return (
    (embed.author?.name.length ?? 0) +
    (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    (embed.footer?.text.length ?? 0) +
    (embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0)
  );
}

// Discord fetches the icon itself and refuses the whole message for an address it finds invalid,
// so only https addresses with a full host name are used.
function iconUrl(value: string | undefined): string | undefined {
  const url = embedUrl(value);
  return url?.startsWith('https://') ? url : undefined;
}

export interface RenderOptions {
  sourceName: string;
  // From the adapter's style.
  icon?: string | undefined;
  colors?: SeverityColorChoices | undefined;
  // The source's own style, which goes before the adapter's.
  style?: SourceStyle | undefined;
}

// Orders, renames, and leaves out fields as the layout says.
export function arrangeFields(fields: MessageField[], layout: EmbedLayout): MessageField[] {
  const listed = layout.fields ?? [];
  const names = new Set(listed.map(({ name }) => name));
  const arranged = listed
    .filter(({ show }) => show)
    .flatMap(({ name, label, inline }) =>
      fields
        .filter((field) => field.name === name)
        .map((field) => ({
          ...field,
          ...(label ? { name: label } : {}),
          ...(inline === undefined ? {} : { inline }),
        })),
    );
  const others = layout.otherFields === false ? [] : fields.filter(({ name }) => !names.has(name));
  return [...arranged, ...others];
}

// Fills {{title}}, {{event}}, {{severity}}, {{source}}, and field names; unknown names become
// empty. A result without any text falls back to the message's own title.
function fillTitle(template: string | undefined, message: StandardMessage, sourceName: string): string {
  if (!template) return message.title;
  const values = new Map([
    ...(message.fields ?? []).map(({ name, value }) => [name.toLowerCase(), value] as const),
    ['title', message.title] as const,
    ['event', message.event] as const,
    ['severity', message.severity] as const,
    ['source', sourceName] as const,
  ]);
  const text = template.replace(/\{\{([^{}]+)\}\}/g, (_, name: string) => {
    return values.get(name.trim().toLowerCase()) ?? '';
  });
  return text.trim() || message.title;
}

// Builds the Discord embed; overflow is truncated with an ellipsis, and the full
// message stays in the log. The title is always present, since Discord refuses an empty embed.
export function renderEmbed(
  message: StandardMessage,
  { sourceName, icon, colors, style }: RenderOptions,
): Embed {
  const layout = layoutFor(style, message.event);
  const url = layout.link === false ? undefined : embedUrl(message.url);
  const image = layout.image ?? 'large';
  const imageUrl = image === 'off' ? undefined : embedUrl(message.imageUrl);
  const authorIcon = iconUrl(style?.icon ?? icon);
  const color = layout.color ?? style?.colors?.[message.severity] ?? colors?.[message.severity];
  const fields = arrangeFields(message.fields ?? [], layout);
  const embed: Embed = {
    ...(layout.author === false
      ? {}
      : {
          author: {
            name: truncate(sourceName, embedLimits.author),
            ...(authorIcon ? { icon_url: authorIcon } : {}),
          },
        }),
    title: truncate(visible(fillTitle(layout.title, message, sourceName)), embedLimits.title),
    ...(message.body?.trim() && layout.body !== false
      ? { description: truncate(message.body, embedLimits.description) }
      : {}),
    ...(url ? { url } : {}),
    color: color ? Number.parseInt(color.slice(1), 16) : severityColors[message.severity],
    ...(fields.length ? { fields: fields.slice(0, embedLimits.fields).map(renderField) } : {}),
    ...(imageUrl ? { [image === 'thumbnail' ? 'thumbnail' : 'image']: { url: imageUrl } } : {}),
    ...(layout.footer === false ? {} : { footer: { text: truncate(message.event, embedLimits.footer) } }),
    ...(layout.timestamp === false ? {} : { timestamp: message.timestamp }),
  };

  // Over the total: drop fields from the end, then shorten the description.
  while (embedLength(embed) > embedLimits.total && embed.fields?.length) {
    embed.fields = embed.fields.slice(0, -1);
    if (embed.fields.length === 0) delete embed.fields;
  }
  const excess = embedLength(embed) - embedLimits.total;
  if (excess > 0 && embed.description) {
    embed.description = truncate(embed.description, Math.max(embed.description.length - excess, 1));
  }
  return embed;
}
