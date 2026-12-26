// Masks secrets inside the URLs of a longer text. Every pattern here is a single run of one
// character class, so the time grows evenly with the length of the text.

// From :// to the first character that ends a URL in running text. JSON text may hold the
// slashes escaped, as in https:\/\/example.com.
const URL_REST = /:(?:\\?\/){2}[^\s"<>]*/g;
// The part of a URL that can hold a login and the host.
const AUTHORITY = /(:(?:\\?\/){2})([^/?#\\]*)/g;
// The start of a query parameter up to its equals sign. JSON text may hold & as \u0026.
const PARAMETER = /(?:[?&#]|\\u0026)([^?&#=\\]*)=/g;
const VALUE_END = /[&#]|\\u0026/g;
// Characters that belong to the text around a URL when they are the last ones.
const CLOSING = new Set(")]}'`.,;:!?*|\\");

function decodeName(name: string): string {
  try {
    // A query writes a space as +.
    return decodeURIComponent(name.replaceAll('+', ' '));
  } catch {
    return name;
  }
}

// The length of a text without the closing characters at its end.
function lengthWithoutClosing(text: string): number {
  let end = text.length;
  while (end > 0 && CLOSING.has(text[end - 1]!)) end--;
  return end;
}

function maskParameters(url: string, isSecret: (name: string) => boolean, mask: string): string {
  let masked = '';
  let copied = 0;
  PARAMETER.lastIndex = 0;
  for (let match = PARAMETER.exec(url); match; match = PARAMETER.exec(url)) {
    if (!isSecret(decodeName(match[1]!))) continue;
    const start = PARAMETER.lastIndex;
    VALUE_END.lastIndex = start;
    const next = VALUE_END.exec(url)?.index;
    const value = url.slice(start, next);
    const length = next === undefined ? lengthWithoutClosing(value) : value.length;
    PARAMETER.lastIndex = start + value.length;
    if (length === 0) continue;
    masked += url.slice(copied, start) + mask;
    copied = start + length;
  }
  return masked + url.slice(copied);
}

// Replaces the login and the values of secret query parameters in every URL of a text. The
// rest of the text stays the same.
export function maskUrls(text: string, isSecret: (name: string) => boolean, mask: string): string {
  return text.replace(URL_REST, (rest) =>
    rest
      // A Markdown link has its address right after its text: [text](address).
      .split('](')
      .map((part) =>
        maskParameters(
          part.replace(AUTHORITY, (whole, slashes: string, authority: string) => {
            const at = authority.lastIndexOf('@');
            return at > 0 ? slashes + mask + authority.slice(at) : whole;
          }),
          isSecret,
          mask,
        ),
      )
      .join(']('),
  );
}
