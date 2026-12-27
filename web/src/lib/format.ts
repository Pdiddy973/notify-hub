const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

// Time only for today, otherwise date and time.
export function formatTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  return date.toDateString() === now.toDateString() ? timeFormat.format(date) : dateTimeFormat.format(date);
}

export function formatFull(iso: string): string {
  return fullFormat.format(new Date(iso));
}

// Strings, brackets, and other values of JSON text.
const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;

// Pretty-prints JSON text; other text is returned unchanged. Only white space changes, since
// writing parsed values again rounds large numbers and drops repeated keys.
export function prettyBody(raw: string): string {
  try {
    JSON.parse(raw);
  } catch {
    return raw;
  }
  const lines: string[] = [];
  let line = '';
  let depth = 0;
  let before = '';
  const breakLine = () => {
    lines.push(line);
    line = '  '.repeat(depth);
  };
  for (const [token] of raw.matchAll(JSON_TOKEN)) {
    const closes = token === '}' || token === ']';
    if (closes) depth--;
    const afterOpen = before === '{' || before === '[';
    if (before === ',' || afterOpen !== closes) breakLine();
    line += token === ':' ? ': ' : token;
    if (token === '{' || token === '[') depth++;
    before = token;
  }
  return [...lines, line].join('\n');
}

export function colorHex(color: number | undefined): string {
  return color === undefined ? '#1e1f22' : `#${color.toString(16).padStart(6, '0')}`;
}

// Turns a name into a source id suggestion, such as "Sonarr 4K" into "sonarr-4k".
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

// Six hex digits, with or without the #.
export const isHexColor = (text: string) => /^#?[0-9a-f]{6}$/i.test(text.trim());

export const toHexColor = (text: string) => `#${text.trim().replace('#', '').toLowerCase()}`;
