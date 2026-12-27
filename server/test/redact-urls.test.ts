import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseBody } from '../src/adapters/index.js';
import { createRedactor } from '../src/security/index.js';
import { createTestHub, postHook, type TestHub } from './support/hub.js';

const redact = createRedactor();
const FORM = 'application/x-www-form-urlencoded';
const MULTIPART = 'multipart/form-data; boundary=b1';
const text = (raw: string) => redact.body(raw, 'text/plain');
const part = (name: string, content: string) =>
  `--b1\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${content}\r\n--b1--\r\n`;

const URL_IN = 'https://user:pass@example.com/status?page=2&apikey=abc&sort=up&access_token=def#top';
const URL_OUT =
  'https://[redacted]@example.com/status?page=2&apikey=[redacted]&sort=up&access_token=[redacted]#top';

describe('secrets in URLs, by body format', () => {
  it('masks JSON strings at any depth', () => {
    const raw = JSON.stringify({
      fields: [{ name: 'Target', value: URL_IN }],
      body: `Down: ${URL_IN} (502)`,
    });
    expect(JSON.parse(redact.body(raw, 'application/json'))).toEqual({
      fields: [{ name: 'Target', value: URL_OUT }],
      body: `Down: ${URL_OUT} (502)`,
    });
    expect(redact.body(JSON.stringify(URL_IN), 'application/json')).toBe(JSON.stringify(URL_OUT));
  });

  it('masks JSON that cannot be parsed', () => {
    expect(redact.body(`{"url":"${URL_IN}",`, 'application/json')).toBe(`{"url":"${URL_OUT}",`);
  });

  it('masks form fields, and JSON inside one', () => {
    const raw = new URLSearchParams({ note: 'a b', url: URL_IN, data: JSON.stringify({ url: URL_IN }) });
    expect(parseBody(redact.body(raw.toString(), FORM), 'form')).toEqual({
      note: 'a b',
      url: URL_OUT,
      data: JSON.stringify({ url: URL_OUT }),
    });
  });

  it('masks text sent with the form type', () => {
    const stored = redact.body(`Down: ${URL_IN}`, FORM);
    expect(stored).not.toMatch(/user|pass|abc|def/);
  });

  it('masks multipart fields, and JSON inside one', () => {
    expect(redact.body(part('url', URL_IN), MULTIPART)).toBe(part('url', URL_OUT));
    expect(redact.body(part('payload', JSON.stringify({ url: URL_IN })), MULTIPART)).toBe(
      part('payload', JSON.stringify({ url: URL_OUT })),
    );
  });

  it.each(['text/plain', 'application/xml', ''])('masks a body of type "%s"', (type) => {
    expect(redact.body(`<url>${URL_IN}</url> and ${URL_IN}, twice`, type)).toBe(
      `<url>${URL_OUT}</url> and ${URL_OUT}, twice`,
    );
  });
});

describe('secrets in URLs, by spelling', () => {
  it.each([
    ['a password with an @', 'https://user:p@ss@example.com/', 'https://[redacted]@example.com/'],
    ['a login without a password', 'https://key1@example.com/1', 'https://[redacted]@example.com/1'],
    ['another scheme', 'postgres://u:p@db:5432/x', 'postgres://[redacted]@db:5432/x'],
    ['a parameter in upper case', 'http://h/?X-Api-Key=abc', 'http://h/?X-Api-Key=[redacted]'],
    ['a parameter name with a space', 'http://h/?api+key=abc', 'http://h/?api+key=[redacted]'],
    ['an encoded parameter name', 'http://h/?api%5Fkey=abc', 'http://h/?api%5Fkey=[redacted]'],
    ['a value with = and ?', 'http://h/?token=ab?c==&x=1', 'http://h/?token=[redacted]&x=1'],
    [
      'a URL inside a parameter',
      'http://h/?to=http://u:p@i/?token=a',
      'http://h/?to=http://[redacted]@i/?token=[redacted]',
    ],
    ['a fragment', 'http://h/#access_token=abc', 'http://h/#access_token=[redacted]'],
    [
      'HTML-escaped separators',
      'http://h/?a=1&amp;token=b&amp;c=2',
      'http://h/?a=1&amp;token=[redacted]&amp;c=2',
    ],
    [
      'JSON-escaped text',
      'Body: {"u":"http:\\/\\/u:p@h\\/?a=1\\u0026token=b"}',
      'Body: {"u":"http:\\/\\/[redacted]@h\\/?a=1\\u0026token=[redacted]"}',
    ],
    ['a sentence around it', 'See (http://h/?token=abc). Bye', 'See (http://h/?token=[redacted]). Bye'],
    [
      'a Markdown link',
      '[http://h/?token=a](http://u:p@h/?token=a) ok',
      '[http://h/?token=[redacted]](http://[redacted]@h/?token=[redacted]) ok',
    ],
  ])('masks %s', (_name, raw, stored) => {
    expect(text(raw)).toBe(stored);
  });

  it.each([
    'https://example.com/a?h=1a26303b&lastWrite=639262182067671290#no-client',
    'plex://movie/60e57c56671dd2002dc5e043/edition/Directors%20Cut',
    'https://example.com/@user/post?email=joe@example.com',
    'https://example.com/?token=&page=1',
    'https://example.com by joe@example.com, token=abc, 10:30 // done',
    '[https://example.com](mailto:joe@example.com)',
    'http://[fd00::5]:8080/?q=%zz&&a==b',
  ])('leaves %s as it is', (raw) => {
    expect(text(raw)).toBe(raw);
    expect(redact.body(JSON.stringify({ raw }), 'application/json')).toBe(JSON.stringify({ raw }));
    expect(redact.body(part('x', raw), MULTIPART)).toBe(part('x', raw));
    const form = `x=${encodeURIComponent(raw)}`;
    expect(redact.body(form, FORM)).toBe(form);
  });

  it('leaves an unencoded form with an address and an email as it is', () => {
    const raw = 'text=see+https://example.com+by+joe@example.com&email=joe@example.com';
    expect(redact.body(raw, FORM)).toBe(raw);
  });
});

describe('captured payloads', () => {
  const dir = fileURLToPath(new URL('./fixtures/', import.meta.url));
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((file) =>
    file.endsWith('.json'),
  );

  it.each(files)('stores %s unchanged', (file) => {
    const raw = readFileSync(dir + file, 'utf8');
    const compact = JSON.stringify(JSON.parse(raw));
    expect(JSON.parse(text(raw))).toEqual(JSON.parse(raw));
    expect(redact.body(compact, 'application/json')).toBe(compact);
    expect(redact.body(part('payload', compact), MULTIPART)).toBe(part('payload', compact));
  });
});

describe('large bodies', () => {
  const MB = 1024 * 1024;
  // Each takes milliseconds when the time grows evenly, and minutes when it grows with the square.
  it.each(['a', ':', '://', '://a@', '@', '?', '&a', '&token=', '!', '](', '\\', '\\u0026', '%'])(
    'handles 1 MB of "%s" quickly',
    (piece) => {
      const run = piece.repeat(Math.floor(MB / piece.length));
      const start = performance.now();
      text(run);
      text(`https://h/?token=${run}`);
      text(`https://h/?token=${run}x`);
      text(`https://${run}`);
      expect(performance.now() - start).toBeLessThan(3000);
    },
  );
});

describe('a webhook with secrets in its URLs', () => {
  let hub: TestHub;
  afterEach(() => hub.close());

  it('leaves none of them in the database', async () => {
    hub = createTestHub({ captureLogs: true });
    await hub.ready;
    const target = 'https://admin1:hunter2@example.com/status?page=2&apikey=key-value-1';
    await postHook(hub, {
      event: 'monitor-down',
      severity: 'error',
      title: 'Website is down',
      body: `Request to ${target} failed`,
      fields: [{ name: 'Target', value: target }],
      url: target,
    });
    await vi.waitFor(() => expect(hub.db.getMessage(1)?.status).toBe('delivered'));

    const stored = hub.db.getMessage(1)!;
    expect(stored.rawPayload).toContain('https://[redacted]@example.com/status?page=2&apikey=[redacted]');
    const tables = hub.sqlite.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .pluck()
      .all() as string[];
    const everything = JSON.stringify(
      tables.map((table) => hub.sqlite.sqlite.prepare(`SELECT * FROM "${table}"`).all()),
    );
    expect(everything).toContain('monitor-down');
    for (const secret of ['admin1', 'hunter2', 'key-value-1']) {
      expect(everything).not.toContain(secret);
      expect(hub.logs.join('\n')).not.toContain(secret);
      expect(JSON.stringify(hub.send.mock.calls)).not.toContain(secret);
    }
  });
});
