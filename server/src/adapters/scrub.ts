import { createRedactor, REDACTED } from '../security/index.js';
import type { ConfigField } from './definition.js';

// Shorter values are left alone; replacing them would mangle ordinary text.
const MIN_SECRET_LENGTH = 6;

const secretNames = createRedactor();

// The values of the options an adapter marks secret, or whose name looks secret, as given to
// one call, each also in its URL-encoded form.
export function secretValues(
  fields: Record<string, ConfigField> | undefined,
  config: Record<string, unknown>,
): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(config)) {
    if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) continue;
    if (!fields?.[name]?.secret && !secretNames.isSecret(name)) continue;
    values.add(value);
    values.add(encodeURIComponent(value));
  }
  // Longest first, so a value that holds another is replaced whole.
  return [...values].sort((a, b) => b.length - a.length);
}

// Replaces every copy of the secrets in the strings and keys of an adapter's output.
export function scrubSecrets<T>(value: T, secrets: string[]): T {
  if (secrets.length === 0) return value;
  const text = (input: string) =>
    secrets.reduce((result, secret) => result.split(secret).join(REDACTED), input);
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return text(item);
    if (Array.isArray(item)) return item.map(walk);
    if (item !== null && typeof item === 'object')
      return Object.fromEntries(Object.entries(item).map(([key, inner]) => [text(key), walk(inner)]));
    return item;
  };
  return walk(value) as T;
}
