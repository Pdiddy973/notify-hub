import { isMultipart, parseMultipart } from '../ingest/multipart.js';
import type { ParseFormat } from './definition.js';

export { configWithDefaults, type ParseFormat } from './definition.js';
export { AdapterHostClosed } from './host.js';
export {
  adapterTemplateFile,
  createAdapterLoader,
  type AdapterLoaderOptions,
  type AdapterRegistry,
  type LoadedAdapter,
} from './loader.js';

// Turns a stored raw payload into the body an adapter receives. A form is URL-encoded or
// multipart, by its content type; uploaded files are left out.
export function parseBody(raw: string, format: ParseFormat, contentType = ''): unknown {
  switch (format) {
    case 'json':
      return JSON.parse(raw) as unknown;
    case 'form':
      if (isMultipart(contentType)) {
        const parts = parseMultipart(raw, contentType);
        if (!parts) throw new Error('The multipart body could not be read');
        return Object.fromEntries(
          parts.filter((part) => part.filename === undefined).map((part) => [part.name, part.content]),
        );
      }
      return Object.fromEntries(new URLSearchParams(raw));
    case 'text':
      return raw;
  }
}
