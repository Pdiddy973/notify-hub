// Masks fields by name in text that looks like JSON but cannot be parsed.

// A field name with its colon: in quotes, or bare after { or a comma. The length limit keeps the
// time even with the length of the text.
const FIELD = /(?:"((?:[^"\\]|\\.){1,200})"|'([^'\n]{1,200})'|[{,]\s*([\w.-]{1,200}))\s*:\s*/g;
const PAIR_NAMES = new Set(['name', 'key']);
// The value of a name field is read only this far, since the same text is read again after it.
const MAX_PAIR_NAME = 200;

function decode(name: string): string {
  try {
    return JSON.parse(`"${name}"`) as string;
  } catch {
    return name;
  }
}

// Where the value that starts here ends. A quote inside a string may not be escaped, so a string
// ends at a quote that a comma, a closing bracket, or the end of the text follows.
function valueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"' || first === "'") {
    for (let at = start + 1; at < text.length; at++) {
      if (text[at] === '\\') at++;
      else if (text[at] === first) {
        let next = at + 1;
        while (next < text.length && /\s/.test(text[next]!)) next++;
        if (next >= text.length || ',}]'.includes(text[next]!)) return at + 1;
        at = next - 1;
      }
    }
    return text.length;
  }
  if (first === '{' || first === '[') {
    let depth = 0;
    for (let at = start; at < text.length; at++) {
      if ('{['.includes(text[at]!)) depth++;
      else if ('}]'.includes(text[at]!) && --depth === 0) return at + 1;
    }
    return text.length;
  }
  let at = start;
  while (at < text.length && !',}]\n'.includes(text[at]!)) at++;
  return at;
}

// maskFor returns what a value is replaced by, or undefined to keep it; rest masks the other text.
export function maskBrokenJson(
  text: string,
  maskFor: (name: string, value: string) => string | undefined,
  rest: (text: string) => string,
): string {
  let masked = '';
  let copied = 0;
  // The name in {"name": "Token", "value": "..."}, until its value.
  let pairName: string | undefined;
  FIELD.lastIndex = 0;
  for (let match = FIELD.exec(text); match; match = FIELD.exec(text)) {
    const name = decode(match[1] ?? match[2] ?? match[3]!);
    const start = FIELD.lastIndex;
    const isValue = name.toLowerCase() === 'value' && pairName !== undefined;
    const isPairName = PAIR_NAMES.has(name.toLowerCase());
    if (!isPairName && !isValue && maskFor(name, '') === undefined) continue;
    const isMasked = maskFor(isValue ? pairName! : name, '') !== undefined;
    const end = isMasked
      ? valueEnd(text, start)
      : start + valueEnd(text.slice(start, start + MAX_PAIR_NAME), 0);
    const value = text.slice(start, end).replace(/^["']|["']$/g, '');
    const mask = maskFor(isValue ? pairName! : name, value);
    if (isValue) pairName = undefined;
    if (mask === undefined) {
      if (isPairName) pairName = value;
      continue;
    }
    masked += `${rest(text.slice(copied, start))}"${mask}"`;
    copied = end;
    FIELD.lastIndex = end;
  }
  return masked + rest(text.slice(copied));
}
