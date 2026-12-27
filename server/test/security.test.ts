import { describe, expect, it } from 'vitest';
import {
  createLiveRedactor,
  createMaskCode,
  createRedactor,
  createSecretBox,
  generateSetupCode,
  generateToken,
  REDACTED,
  setupCodesMatch,
  tokenHint,
  tokensMatch,
} from '../src/security/index.js';

describe('secret box', () => {
  const box = createSecretBox('a'.repeat(64));

  it('round-trips a secret and never stores it in plain text', () => {
    const sealed = box.encrypt('bot-token-value');
    expect(sealed).not.toContain('bot-token-value');
    expect(box.decrypt(sealed)).toBe('bot-token-value');
  });

  it('uses a fresh IV for every encryption', () => {
    expect(box.encrypt('same')).not.toBe(box.encrypt('same'));
  });

  it('rejects a tampered value and a different key', () => {
    const sealed = box.encrypt('secret');
    const raw = Buffer.from(sealed.slice(3), 'base64');
    raw[raw.length - 1]! ^= 1;
    expect(() => box.decrypt(`v1:${raw.toString('base64')}`)).toThrow();
    expect(() => createSecretBox('b'.repeat(64)).decrypt(sealed)).toThrow();
  });
});

describe('tokens', () => {
  it('generates 256-bit URL-safe tokens', () => {
    const token = generateToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(token);
  });

  it('matches only identical tokens', () => {
    expect(tokensMatch('abc', 'abc')).toBe(true);
    expect(tokensMatch('abc', 'abd')).toBe(false);
    expect(tokensMatch('', 'abc')).toBe(false);
  });

  it('keeps only a hint of a rejected token', () => {
    expect(tokenHint('abcdefgh')).toBe('abcd...(8)');
  });
});

describe('setup code', () => {
  it('generates readable 12-character codes in groups of four', () => {
    const code = generateSetupCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(generateSetupCode()).not.toBe(code);
  });

  it('matches regardless of case, spaces, and dashes', () => {
    expect(setupCodesMatch('abcd efgh-jkmn', 'ABCD-EFGH-JKMN')).toBe(true);
    expect(setupCodesMatch('ABCD-EFGH-JKMM', 'ABCD-EFGH-JKMN')).toBe(false);
    expect(setupCodesMatch('', 'ABCD-EFGH-JKMN')).toBe(false);
  });
});

describe('redactor', () => {
  const redact = createRedactor();

  it('masks secret headers in any spelling', () => {
    expect(
      redact.headers({ authorization: 'Bearer x', 'x-api-key': 'k', 'content-type': 'application/json' }),
    ).toEqual({ authorization: REDACTED, 'x-api-key': REDACTED, 'content-type': 'application/json' });
  });

  it('gives values masked by an added term a code that tells them apart', () => {
    const live = (secret: string) => createLiveRedactor(() => ['host', 'prénom'], createMaskCode(secret));
    const mask = (value: unknown, secret = 'a') =>
      JSON.parse(live(secret).body(JSON.stringify(value), 'application/json'));
    const { host } = mask({ host: 'vm-a' });
    expect(host).toMatch(/^\[redacted [0-9a-f]{8}\]$/);
    expect(mask({ host: 'vm-a' }).host).toBe(host);
    expect(mask({ host: 'vm-b' }).host).not.toBe(host);
    expect(mask({ host: 'vm-a' }, 'b').host).not.toBe(host);
    // Secrets get no code, also when an added term matches them too.
    expect(mask({ hostToken: 'vm-a' }).hostToken).toBe(REDACTED);
    // The same letter as one character or as two.
    expect(Object.values(mask({ ['pre\u0301nom']: 'x' }))[0]).toMatch(/^\[redacted /);
  });

  it('masks the value of a name and value pair by its name', () => {
    const raw = JSON.stringify({
      fields: [
        { name: 'API key', value: 'K1' },
        { Name: 'Target', Value: 'kept' },
        { key: 'token', value: { a: 'K2' } },
      ],
    });
    expect(JSON.parse(redact.body(raw, 'application/json'))).toEqual({
      fields: [
        { name: 'API key', value: REDACTED },
        { Name: 'Target', Value: 'kept' },
        { key: 'token', value: REDACTED },
      ],
    });
  });

  it('masks secrets in URLs inside headers', () => {
    expect(redact.headers({ referer: 'https://user:pass@example.com/?apikey=K&page=2' })).toEqual({
      referer: `https://${REDACTED}@example.com/?apikey=${REDACTED}&page=2`,
    });
  });

  it('masks nested JSON fields', () => {
    const raw = JSON.stringify({ title: 'hi', apiKey: 'k1', nested: [{ PASSWORD: 'p', keep: 1 }] });
    expect(JSON.parse(redact.body(raw, 'application/json; charset=utf-8'))).toEqual({
      title: 'hi',
      apiKey: REDACTED,
      nested: [{ PASSWORD: REDACTED, keep: 1 }],
    });
  });

  it('masks any field whose name contains a secret word', () => {
    const raw = JSON.stringify({
      client_secret: 'a',
      refresh_token: 'b',
      botToken: 'c',
      webhookPassword: 'd',
      passwd: 'e',
      privateKey: 'f',
      'aws.credentials': 'g',
      author: 'kept',
      title: 'kept',
    });
    expect(JSON.parse(redact.body(raw, 'application/json'))).toEqual({
      client_secret: REDACTED,
      refresh_token: REDACTED,
      botToken: REDACTED,
      webhookPassword: REDACTED,
      passwd: REDACTED,
      privateKey: REDACTED,
      'aws.credentials': REDACTED,
      author: 'kept',
      title: 'kept',
    });
  });

  it('masks form fields', () => {
    expect(redact.body('title=hi&token=t1', 'application/x-www-form-urlencoded')).toBe(
      `title=hi&token=${encodeURIComponent(REDACTED)}`,
    );
  });

  it('masks JSON whatever the content type says', () => {
    const raw = JSON.stringify({ title: 'hi', password: 'hunter2' });
    for (const type of ['', 'text/plain', 'application/octet-stream', 'application/x-www-form-urlencoded']) {
      expect(JSON.parse(redact.body(raw, type)), type).toEqual({ title: 'hi', password: REDACTED });
    }
    expect(redact.body(`\n [${raw}]`, 'text/plain')).not.toContain('hunter2');
    // Only the last of two equal keys survives parsing.
    const repeated = '{"auth":{"password":"hunter2"},"auth":null}';
    expect(redact.body(repeated, 'text/plain')).toBe('{"auth":null}');
  });

  it('masks JSON inside a text value, and leaves other text as written', () => {
    const inner = '{"password": "hunter2", "list": [1, 2]}';
    const { payload } = JSON.parse(redact.body(JSON.stringify({ payload: inner }), 'application/json'));
    expect(JSON.parse(payload)).toEqual({ password: REDACTED, list: [1, 2] });
    const hidden = '{"auth":{"password":"hunter2"},"auth":null}';
    expect(redact.body(JSON.stringify({ hidden }), 'application/json')).not.toContain('hunter2');
    const plain = JSON.stringify({ a: '[ 1,  2 ]', b: '{ "x": 1.0 }', c: '[ok] done' });
    expect(redact.body(plain, 'application/json')).toBe(plain);
  });

  it.each([
    ['an unescaped quote', '{"token": "s3cret", "m": "disk "sda" failed"}'],
    ['an unescaped quote in the secret', '{"token": "ab"s3cret", "m": 1}'],
    ['a missing bracket', '{"a": {"password": "s3cret"'],
    ['a cut off value', '{"a": 1, "api_key": "s3cre'],
    ['a number', '{"pin_token": 5353, "a": }'],
    ['an object', '{"credentials": {"user": "s3cret", "x": ["s3cret"]}, "a": }'],
    ['a trailing comma', '{"cookie":"s3cret",}'],
    ['single quotes', "{'password': 's3cret', 'a': 1}"],
    ['bare names', '{password: "s3cret", a: 1}'],
    ['an escaped name', '{"\\u0074oken": "s3cret",}'],
    ['a name and value pair', '{"name": "Token", "value": "s3cret",}'],
    ['a URL', '{"url": "https://u:s3cret@example.com/?token=s3cret",}'],
  ])('masks JSON that cannot be parsed: %s', (_, raw) => {
    for (const type of ['application/json', 'text/plain', 'application/x-www-form-urlencoded']) {
      const stored = redact.body(raw, type);
      expect(stored, type).not.toMatch(/s3cre|5353/);
      expect(decodeURIComponent(stored), type).toContain(REDACTED);
    }
  });

  it('keeps JSON without secrets as it was sent, large numbers included', () => {
    const raw = '{ "id": 123456789012345678, "size": 1.0 }';
    for (const type of ['application/json', 'text/plain', 'application/x-www-form-urlencoded']) {
      expect(redact.body(raw, type), type).toBe(raw);
    }
  });

  it('keeps the fields around a masked one in broken JSON', () => {
    expect(
      redact.body('{"token": "s3cret", "name": "disk", "value": 9, "m": "a "b" c"}', 'application/json'),
    ).toBe(`{"token": "${REDACTED}", "name": "disk", "value": 9, "m": "a "b" c"}`);
  });

  it('reads long broken JSON in even time', () => {
    const started = performance.now();
    for (const part of ['"', '{"a', '"name":', '"token" ', ', ', '"value":"', '{"token":{', "'"]) {
      redact.body(`{${part.repeat(300_000 / part.length)}`, 'application/json');
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('leaves malformed JSON and plain text unchanged', () => {
    expect(redact.body('{not json', 'application/json')).toBe('{not json');
    expect(redact.body('token=abc', 'text/plain')).toBe('token=abc');
  });
});
