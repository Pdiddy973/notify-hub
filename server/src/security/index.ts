import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { formatMultipart, isMultipart, parseMultipart } from '../ingest/multipart.js';
import { maskUrls } from './urls.js';

// Compares tokens in constant time; hashing first gives both sides the same length.
export function tokensMatch(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

// A 256-bit random token, URL-safe.
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

// Hides every run of characters as long as a generated token.
export function maskTokenShaped(text: string): string {
  return text.replace(/[A-Za-z0-9_-]{43,}/g, REDACTED);
}

// Crockford base32: no I, L, O, or U, so the code is easy to read from a log and type.
const SETUP_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// A 60-bit one-time code for first-run setup, as XXXX-XXXX-XXXX.
export function generateSetupCode(): string {
  const chars = [...randomBytes(12)].map((byte) => SETUP_CODE_ALPHABET[byte % 32]).join('');
  return chars.match(/.{4}/g)!.join('-');
}

// Compares setup codes without regard to case, spaces, or dashes, in constant time.
export function setupCodesMatch(given: string, expected: string): boolean {
  const clean = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, '');
  return tokensMatch(clean(given), clean(expected));
}

// The first 4 characters and the length: all that is kept of a rejected token.
export function tokenHint(token: string): string {
  return `${token.slice(0, 4)}...(${token.length})`;
}

// Encrypts and decrypts stored secrets (AES-256-GCM, key from APP_SECRET).
export interface SecretBox {
  encrypt(plain: string): string;
  decrypt(sealed: string): string;
}

const SEALED_PREFIX = 'v1:';

export function createSecretBox(appSecret: string): SecretBox {
  const key = Buffer.from(hkdfSync('sha256', appSecret, '', 'notify-hub secrets', 32));
  return {
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return SEALED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    decrypt(sealed) {
      if (!sealed.startsWith(SEALED_PREFIX)) throw new Error('Unknown secret format');
      const raw = Buffer.from(sealed.slice(SEALED_PREFIX.length), 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

export const REDACTED = '[redacted]';
export const FILE_REMOVED = '[file not stored]';
export const UNREADABLE_MULTIPART = '[multipart body not stored: it could not be read]';

// A header or field is masked before storage when its name contains one of these words,
// compared without case, dashes, underscores, dots, or spaces: refresh_token and x-api-key both match.
export const defaultRedactTerms = [
  'authorization',
  'cookie',
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'privatekey',
  'credential',
];

export interface Redactor {
  // True when a field with this name is masked.
  isSecret(name: string): boolean;
  headers(headers: Record<string, string>): Record<string, string>;
  // Masks matching fields in JSON, form, and multipart bodies, and drops uploaded files. In
  // every body, URLs lose their login and the values of matching query parameters. A multipart
  // body that cannot be read is not kept.
  body(raw: string, contentType: string): string;
}

// Masks the built-in terms and the ones extraTerms returns at that moment.
export function createLiveRedactor(extraTerms: () => string[]): Redactor {
  let current = { key: '[]', redactor: createRedactor() };
  const redactor = () => {
    const extra = extraTerms();
    const key = JSON.stringify(extra);
    if (key !== current.key) {
      current = { key, redactor: createRedactor([...defaultRedactTerms, ...extra]) };
    }
    return current.redactor;
  };
  return {
    isSecret: (name) => redactor().isSecret(name),
    headers: (headers) => redactor().headers(headers),
    body: (raw, contentType) => redactor().body(raw, contentType),
  };
}

export function createRedactor(terms: string[] = defaultRedactTerms): Redactor {
  const normalize = (name: string) => name.toLowerCase().replace(/[-_. ]/g, '');
  const secretTerms = terms.map(normalize);
  const isSecret = (name: string) => {
    const normalized = normalize(name);
    return secretTerms.some((term) => normalized.includes(term));
  };

  const redactText = (text: string) => maskUrls(text, isSecret, REDACTED);

  const redactValue = (value: unknown): unknown => {
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.map(redactValue);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [key, isSecret(key) ? REDACTED : redactValue(inner)]),
      );
    }
    return value;
  };

  // A form value; one that holds a JSON object or list is masked inside.
  const redactField = (name: string, value: string): string => {
    if (isSecret(name)) return REDACTED;
    if (!/^\s*[{[]/.test(value)) return redactText(value);
    try {
      return JSON.stringify(redactValue(JSON.parse(value)));
    } catch {
      return redactText(value);
    }
  };

  return {
    isSecret,
    headers(headers) {
      return Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key, isSecret(key) ? REDACTED : value]),
      );
    },
    body(raw, contentType) {
      if (isMultipart(contentType)) {
        const parts = parseMultipart(raw, contentType);
        if (!parts) return UNREADABLE_MULTIPART;
        return formatMultipart(
          parts.map((part) => ({
            ...part,
            content: part.filename === undefined ? redactField(part.name, part.content) : FILE_REMOVED,
          })),
          contentType,
        );
      }
      // Other multipart kinds are not read, and may hold files and secrets.
      if (/^\s*multipart\//i.test(contentType)) return UNREADABLE_MULTIPART;
      const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
      const json = type === 'application/json' || type.endsWith('+json');
      const form = type === 'application/x-www-form-urlencoded';
      // curl -d sends JSON labeled as a form, so a form body that parses as JSON is treated as JSON.
      if (json || form) {
        try {
          return JSON.stringify(redactValue(JSON.parse(raw)));
        } catch {
          if (json) return redactText(raw);
        }
      }
      if (form) {
        const params = [...new URLSearchParams(raw)];
        // Text sent with the form type has no field names, so a URL can stand where a name does.
        const masked = params.map(([key, value]): [string, string] => [
          redactText(key),
          redactField(key, value),
        ]);
        const same = masked.every(
          ([key, value], index) => key === params[index]![0] && value === params[index]![1],
        );
        if (same) return raw;
        return new URLSearchParams(masked).toString();
      }
      // Adapters read JSON whatever its label, so its fields are masked by name here too.
      if (/^\s*[{[]/.test(raw)) {
        try {
          return JSON.stringify(redactValue(JSON.parse(raw)));
        } catch {
          return redactText(raw);
        }
      }
      return redactText(raw);
    },
  };
}
