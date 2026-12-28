import { z } from 'zod';

// The adapter file format (PLAN.md section 7). This module is bundled into the adapter
// worker, so it imports only zod.

export const SEVERITIES = ['info', 'success', 'warning', 'error', 'debug'] as const;

export const adapterIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,47}$/, 'id must be up to 48 lowercase letters, numbers, and dashes');

const configFieldSchema = z
  .object({
    // url takes only http(s) addresses.
    type: z.enum(['string', 'number', 'boolean', 'url']),
    label: z.string().min(1),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    help: z.string().optional(),
    // Never written to a settings export.
    secret: z.boolean().optional(),
    // The url option a secret is sent to; it is cleared when that address becomes another host.
    sentTo: z.string().optional(),
    // Offers a Test button for a key with sentTo: a GET of path under that address, with the key
    // in header. name is the app, which must match the appName in its answer when it gives one.
    test: z
      .object({
        name: z.string().min(1).max(100),
        path: z.string().startsWith('/', 'path must start with /'),
        header: z.string().regex(/^[A-Za-z0-9-]+$/, 'header must be a header name'),
      })
      .strict()
      .optional(),
  })
  .strict();

const styleSchema = z
  .object({
    icon: z.url({ protocol: /^https?$/, error: 'style.icon must be an http(s) URL' }).optional(),
    colors: z
      .partialRecord(z.enum(SEVERITIES), z.string().regex(/^#[0-9a-f]{6}$/i, 'Colors look like #3498db'))
      .optional(),
  })
  .strict();

// fetch:<host> allows requests to that host; a port, when given, must match too. fetch:{option}
// allows the host and port of the address in that url option of the source. shared:<app> lets a
// source without its own address and key use the ones under Settings, Connected apps.
export const permissionSchema = z
  .string()
  .regex(
    /^(fetch:([a-z0-9.-]+(:\d{1,5})?|\{[a-z_][a-z0-9_]*\})|shared:(radarr|sonarr))$/i,
    'Permissions look like fetch:api.example.com, fetch:{appUrl}, or shared:radarr',
  )
  .refine(
    (permission) => !/^shared:/i.test(permission) || /^shared:(radarr|sonarr)$/.test(permission),
    'Write shared permissions in lowercase, such as shared:radarr',
  );

// Apps whose address and key are entered once under Settings, by the options they fill.
export const SHARED_APPS = {
  radarr: { name: 'Radarr', url: 'radarrUrl', key: 'radarrKey' },
  sonarr: { name: 'Sonarr', url: 'sonarrUrl', key: 'sonarrKey' },
} as const;
export type SharedAppId = keyof typeof SHARED_APPS;
export type SharedApps = Partial<Record<SharedAppId, { url: string; key: string }>>;

// The app a permission such as shared:radarr names.
export function sharedAppOf(permission: string): SharedAppId | undefined {
  const app = /^shared:(.+)$/i.exec(permission)?.[1]?.toLowerCase();
  return app && Object.hasOwn(SHARED_APPS, app) ? (app as SharedAppId) : undefined;
}

// The approved fetch permissions that reach a host other than a Radarr or Sonarr address.
export function otherFetchHosts(granted: string[]): string[] {
  const appUrls = Object.values(SHARED_APPS).map(({ url }) => url);
  return granted.filter((permission) => {
    if (!permission.toLowerCase().startsWith('fetch:')) return false;
    const option = permissionOption(permission);
    return option === undefined || !(appUrls as string[]).includes(option);
  });
}

// A source that leaves both the address and the key of an app empty gets the shared ones, when
// the adapter's shared permission is approved. Nothing is filled while the adapter may fetch from
// any host other than a Radarr or Sonarr address, so a shared key reaches only those addresses.
export function withSharedApps(
  granted: string[],
  shared: SharedApps,
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (otherFetchHosts(granted).length) return config;
  const filled = { ...config };
  for (const permission of granted) {
    const app = sharedAppOf(permission);
    const values = app && shared[app];
    if (!app || !values?.url || !values.key) continue;
    const { url, key } = SHARED_APPS[app];
    const isEmpty = (option: string) => String(filled[option] ?? '').trim() === '';
    if (isEmpty(url) && isEmpty(key)) Object.assign(filled, { [url]: values.url, [key]: values.key });
  }
  return filled;
}

// The option a permission such as fetch:{appUrl} takes its host from.
export function permissionOption(permission: string): string | undefined {
  return /^fetch:\{(.+)\}$/i.exec(permission)?.[1];
}

// A value picked from a field: values maps what the field holds to the result.
const choiceSchema = z
  .object({
    from: z.string().min(1),
    values: z.record(z.string(), z.string()),
    default: z.string().optional(),
  })
  .strict();

// Templates fill {{body.path}}, {{headers.name}}, and {{config.name}} from the request.
export const mapSchema = z
  .object({
    event: z.union([z.string(), choiceSchema]),
    severity: z.union([z.string(), choiceSchema]),
    title: z.string(),
    body: z.string().optional(),
    url: z.string().optional(),
    imageUrl: z.string().optional(),
    key: z.string().optional(),
    fields: z
      .array(z.object({ name: z.string(), value: z.string(), inline: z.boolean().optional() }).strict())
      .optional(),
  })
  .strict();
export type AdapterMap = z.infer<typeof mapSchema>;

const sampleSchema = z
  .object({
    name: z.string().min(1).max(100),
    body: z.unknown(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();

// Text to paste into the service, shown with a copy button.
const snippetSchema = z
  .object({ label: z.string().min(1).max(100), text: z.string().min(1).max(10_000) })
  .strict();

// Event names with a short description, in the order the UI lists them.
const eventsSchema = z
  .record(z.string().min(1).max(100), z.string().max(200))
  .refine((events) => Object.keys(events).length <= 100, 'List up to 100 events');

// Checks an adapter file as the worker describes it: functions cannot leave the adapter's
// context, so normalize arrives as true and any other function as the text '[function]'.
export const adapterFileSchema = z
  .object({
    id: adapterIdSchema,
    name: z.string().min(1).max(100),
    version: z.number().int().nonnegative().optional(),
    parse: z.enum(['json', 'form', 'text']),
    normalize: z.literal(true, { error: 'normalize must be a function' }).optional(),
    map: mapSchema.optional(),
    samples: z.array(sampleSchema).min(1, 'Add at least one sample'),
    config: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), configFieldSchema).optional(),
    style: styleSchema.optional(),
    help: z.string().max(4000).optional(),
    snippets: z.array(snippetSchema).max(5).optional(),
    events: eventsSchema.optional(),
    permissions: z.array(permissionSchema).optional(),
    onlyChanges: z.boolean().optional(),
  })
  .strict()
  .refine((file) => Boolean(file.normalize) !== Boolean(file.map), {
    message: 'Give either normalize or map, not both',
  })
  .refine(
    (file) =>
      (file.permissions ?? []).every((permission) => {
        const option = permissionOption(permission);
        return option === undefined || file.config?.[option]?.type === 'url';
      }),
    { path: ['permissions'], message: 'fetch:{option} must name a config field of type url' },
  )
  .refine(
    (file) =>
      (file.permissions ?? []).every((permission) => {
        const app = sharedAppOf(permission);
        if (!app) return true;
        const { url, key } = SHARED_APPS[app];
        return file.config?.[url]?.type === 'url' && file.config[key]?.secret === true;
      }),
    {
      path: ['permissions'],
      message:
        'shared:<app> needs the url option and the secret key option it fills, such as radarrUrl and radarrKey',
    },
  )
  // A default address would be one the admin never entered, so a shared key could reach it.
  .refine(
    (file) =>
      !(file.permissions ?? []).some((permission) => sharedAppOf(permission)) ||
      Object.values(SHARED_APPS).every(({ url }) => file.config?.[url]?.default === undefined),
    {
      path: ['config'],
      message: 'An adapter that asks for shared:<app> cannot give radarrUrl or sonarrUrl a default',
    },
  )
  .refine(
    ({ config = {} }) =>
      Object.values(config).every(({ sentTo }) => sentTo === undefined || config[sentTo]?.type === 'url'),
    { path: ['config'], message: 'sentTo must name a config field of type url' },
  )
  .refine(
    ({ config = {} }) =>
      Object.values(config).every(({ test, sentTo, type }) => !test || (sentTo && type === 'string')),
    { path: ['config'], message: 'test needs a string field with sentTo' },
  );

export type ConfigField = z.infer<typeof configFieldSchema>;

// What is wrong with a value for an option, or undefined when it fits the field.
export function optionProblem(field: ConfigField, value: unknown): string | undefined {
  const wanted = field.type === 'url' ? 'string' : field.type;
  if (typeof value !== wanted) return `Enter a ${wanted}`;
  if (field.type === 'url' && value !== '' && !isHttpUrl(String(value))) {
    return 'Enter a full address, such as http://10.0.0.5:8989';
  }
  return undefined;
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) && URL.canParse(value);
}

export type AdapterStyle = z.infer<typeof styleSchema>;
export type AdapterSample = z.infer<typeof sampleSchema>;
export type AdapterSnippet = z.infer<typeof snippetSchema>;
export type ParseFormat = 'json' | 'form' | 'text';

// fetch as adapters get it: timeoutMs ends a slow request.
export type AdapterFetch = (url: string, init?: RequestInit & { timeoutMs?: number }) => Promise<Response>;

// What normalize receives. fetch is present only when a fetch permission is approved.
export interface AdapterInput {
  body: unknown;
  headers: Record<string, string>;
  config: Record<string, unknown>;
  fetch?: AdapterFetch;
}

// The shape of an adapter file, for typing built-in adapters.
export interface AdapterDefinition {
  id: string;
  name: string;
  version?: number;
  parse: ParseFormat;
  normalize?(input: AdapterInput): unknown[] | Promise<unknown[]>;
  map?: AdapterMap;
  samples: AdapterSample[];
  config?: Record<string, ConfigField>;
  style?: AdapterStyle;
  help?: string;
  snippets?: AdapterSnippet[];
  // The events it sends, for choosing channels before the first one arrives. Others still work.
  events?: Record<string, string>;
  permissions?: string[];
  // Offers "Only post when the status changes" on the source page, on or off by default. The
  // status is the severity of the messages with the same key.
  onlyChanges?: boolean;
}

// The parts of a loaded adapter the main thread keeps; everything here can be cloned.
export interface AdapterMeta {
  id: string;
  name: string;
  version?: number;
  parse: ParseFormat;
  samples: AdapterSample[];
  config: Record<string, ConfigField>;
  style?: AdapterStyle;
  help?: string;
  snippets?: AdapterSnippet[];
  events?: Record<string, string>;
  permissions: string[];
  onlyChanges?: boolean;
}

export function adapterMeta(file: Omit<AdapterDefinition, 'normalize'>): AdapterMeta {
  return {
    id: file.id,
    name: file.name,
    ...(file.version === undefined ? {} : { version: file.version }),
    parse: file.parse,
    samples: file.samples,
    config: file.config ?? {},
    ...(file.style ? { style: file.style } : {}),
    ...(file.help ? { help: file.help } : {}),
    ...(file.snippets ? { snippets: file.snippets } : {}),
    ...(file.events ? { events: file.events } : {}),
    permissions: [...new Set(file.permissions ?? [])],
    ...(file.onlyChanges === undefined ? {} : { onlyChanges: file.onlyChanges }),
  };
}

// Config values for normalize: the file's defaults, overridden by the source's values.
export function configWithDefaults(
  fields: Record<string, ConfigField>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const defaults = Object.fromEntries(
    Object.entries(fields).flatMap(([name, field]) =>
      field.default === undefined ? [] : [[name, field.default]],
    ),
  );
  return { ...defaults, ...values };
}
