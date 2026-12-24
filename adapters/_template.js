// Notify Hub adapter template.
// Copy this file to a new name without the leading underscore, such as my-service.js, in the
// adapters folder; the hub loads it within a second and shows it on the Adapters page.
// Files starting with _ are never loaded as adapters, but adapters can import them as helpers.
// Adapters may import only other files in this folder: no npm packages and no node: modules.
// They run with the JavaScript built-ins only: no timers, no URL class, and console output
// is discarded.

export default {
  // Unique id: lowercase letters, numbers, and dashes. The same id as a built-in adapter
  // replaces that adapter.
  id: 'my-service',

  // Name shown in the type list when you add a source.
  name: 'My Service',

  // Your own version number, shown on the Adapters page.
  version: 1,

  // How the request body is read: 'json', 'form' (URL-encoded or multipart), or 'text'.
  parse: 'json',

  // Settings each source of this type can have; normalize receives them as config.
  // type is 'string', 'number', 'boolean', or 'url', which takes only http(s) addresses.
  // Add secret: true to one that must not appear in a settings export.
  config: {
    baseUrl: { type: 'url', label: 'Service URL', default: '' },
  },

  // Default look: an https icon that Discord can reach, shown beside the source name.
  style: {
    icon: 'https://example.com/icon.png',
    colors: { error: '#e74c3c' },
  },

  // Turns one request into standard messages. Return [] to ignore the event on purpose.
  // Receives body, headers, and config, plus fetch when a fetch permission is approved.
  // Each message needs event, severity (info, success, warning, error, or debug), and title;
  // body, fields (up to 25 of { name, value, inline }), url, imageUrl, and key are optional.
  // searchBody: false keeps rules that look for text out of the body.
  normalize({ body, config }) {
    return [
      {
        event: body.event,
        severity: body.ok ? 'success' : 'error',
        title: body.title,
        body: body.message,
        fields: [{ name: 'Host', value: String(body.host ?? 'unknown'), inline: true }],
        ...(config.baseUrl ? { url: config.baseUrl } : {}),
      },
    ];
  },

  // A declarative alternative to normalize for simple services; use one or the other.
  // {{body.x}}, {{headers.x}}, and {{config.x}} are filled from the request.
  // map: {
  //   event: '{{body.event}}',
  //   severity: { from: 'body.ok', values: { true: 'success', false: 'error' }, default: 'info' },
  //   title: '{{body.title}}',
  //   body: '{{body.message}}',
  //   fields: [{ name: 'Host', value: '{{body.host}}', inline: true }],
  // },

  // Example payloads: checked on every load, run by the Run samples button, and the first
  // one is sent by the source's test button. Save real payloads from your service here.
  samples: [
    {
      name: 'check passed',
      body: { event: 'check', ok: true, title: 'All good', message: 'Check passed', host: 'nas' },
    },
  ],

  // The events normalize sends, each with a short description. The Routing page offers them
  // before the first one arrives; events that are not listed still work.
  events: { check: 'The result of a check' },

  // Setup steps shown on the source page, as plain text.
  help: 'Add the webhook URL from this page in My Service, under its notification settings.',

  // Text to paste into the service, shown below help with a copy button.
  // snippets: [{ label: 'Request body', text: '{"title": "{{ title }}"}' }],

  // For services that report a status: true or false offers "Only post when the status
  // changes" on the source page, on or off by default. The hub compares the severity of
  // messages with the same key, so normalize must return a key, such as host plus check.
  // onlyChanges: true,

  // Network access, each entry approved on the Adapters page: fetch:<host> lets normalize
  // call fetch for that host only, and fetch:{appUrl} for the address in the url option appUrl.
  // Without an approved permission there is no fetch.
  permissions: [],
};
