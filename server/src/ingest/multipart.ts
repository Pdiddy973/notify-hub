// Reads and writes multipart/form-data bodies held as text.

export interface FormPart {
  name: string;
  // Present when the part is an uploaded file.
  filename?: string;
  type?: string;
  content: string;
}

export const isMultipart = (contentType: string) => /^\s*multipart\/form-data\s*(;|$)/i.test(contentType);

function boundaryOf(contentType: string): string | undefined {
  const match = /;\s*boundary=(?:"([^"\r\n]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType);
  return match?.[1] ?? match?.[2];
}

function parsePart(chunk: string): FormPart | undefined {
  const start = /^[ \t]*\r\n/.exec(chunk);
  const end = chunk.indexOf('\r\n\r\n');
  if (!start || end === -1) return undefined;
  const headers = chunk.slice(start[0].length, end).split('\r\n');
  const header = (name: string) =>
    headers
      .find((line) => line.toLowerCase().startsWith(`${name}:`))
      ?.slice(name.length + 1)
      .trim();
  const disposition = header('content-disposition') ?? '';
  const name = /;\s*name="([^"]*)"/i.exec(disposition)?.[1];
  if (name === undefined) return undefined;
  const isFile = /;\s*filename\*?=/i.test(disposition);
  const type = header('content-type');
  return {
    name,
    ...(isFile ? { filename: /;\s*filename="([^"]*)"/i.exec(disposition)?.[1] ?? 'file' } : {}),
    ...(type ? { type } : {}),
    content: chunk.slice(end + 4),
  };
}

// The parts of a body, or undefined when any of it cannot be read.
export function parseMultipart(raw: string, contentType: string): FormPart[] | undefined {
  const boundary = boundaryOf(contentType);
  if (!boundary) return undefined;
  const chunks = `\r\n${raw}`.split(`\r\n--${boundary}`).slice(1);
  const end = chunks.findIndex((chunk) => chunk.startsWith('--'));
  if (end === -1) return undefined;
  const parts: FormPart[] = [];
  for (const chunk of chunks.slice(0, end)) {
    const part = parsePart(chunk);
    if (!part) return undefined;
    parts.push(part);
  }
  return parts;
}

// Writes parts back with the boundary named in the content type.
export function formatMultipart(parts: FormPart[], contentType: string): string {
  const boundary = boundaryOf(contentType) ?? '';
  const written = parts.map(({ name, filename, type, content }) => {
    const file = filename === undefined ? '' : `; filename="${filename}"`;
    const typeLine = type ? `Content-Type: ${type}\r\n` : '';
    return `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${file}\r\n${typeLine}\r\n${content}\r\n`;
  });
  return `${written.join('')}--${boundary}--\r\n`;
}
