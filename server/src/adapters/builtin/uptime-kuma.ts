import type { AdapterDefinition } from '../definition.js';
import { list, obj, optional, slug, text, type ArrField, type ArrMessage, type Json } from './_arr.js';

const SEVERITY: Record<string, ArrMessage['severity']> = {
  'monitor-up': 'success',
  'monitor-down': 'error',
  'monitor-pending': 'warning',
  'monitor-maintenance': 'info',
  test: 'debug',
};

// The custom body to paste into Uptime Kuma.
const TEMPLATE = `{%- assign s = heartbeatJSON.status -%}
{%- assign name = monitorJSON.name | default: "Uptime Kuma" -%}
{%- if s == 0 -%}{%- assign ev = "monitor-down" -%}{%- assign sev = "error" -%}{%- assign word = "is down" -%}
{%- elsif s == 1 -%}{%- assign ev = "monitor-up" -%}{%- assign sev = "success" -%}{%- assign word = "is up" -%}
{%- elsif s == 2 -%}{%- assign ev = "monitor-pending" -%}{%- assign sev = "warning" -%}{%- assign word = "is pending" -%}
{%- elsif s == 3 -%}{%- assign ev = "monitor-maintenance" -%}{%- assign sev = "info" -%}{%- assign word = "is in maintenance" -%}
{%- else -%}{%- assign ev = "test" -%}{%- assign sev = "info" -%}{%- assign word = "test notification" -%}{%- endif -%}
{%- assign target = monitorJSON.url | default: "https://" -%}
{%- if target == "https://" or target == "http://" -%}{%- assign target = monitorJSON.hostname | default: "-" -%}{%- endif -%}
{
  "event": "{{ ev }}",
  "severity": "{{ sev }}",
  "title": {{ name | append: " " | append: word | json }},
  "body": {{ heartbeatJSON.msg | default: msg | default: "" | json }},
  "fields": [
    {"name": "Type", "value": {{ monitorJSON.type | default: "-" | json }}, "inline": true},
    {"name": "Ping", "value": {{ heartbeatJSON.ping | default: "-" | append: "" | json }}, "inline": true},
    {"name": "Target", "value": {{ target | json }}}
  ],
  "key": {{ "kuma-" | append: monitorJSON.id | json }}
}`;

// A login or query in a monitored address can hold a password or key, so neither is posted.
const address = (value: string) =>
  value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1').replace(/[?#].*$/s, '');

// The same for every address in a text, up to the punctuation that closes it.
const cleanText = (value: string) =>
  value.replace(/[a-z][a-z0-9+.-]*:\/\/\S+?(?=[\])>"',.;:]*(\s|$))/gi, address);

// Leaves out a dash, and the bare https:// of a monitor without a web address.
function field(item: Json): ArrField[] {
  const name = text(item.name).trim();
  const value = text(item.value).trim();
  if (!name || !value || value === '-' || /^https?:\/\/$/i.test(value)) return [];
  if (name === 'Ping' && /^\d+(\.\d+)?$/.test(value)) return [{ name, value: `${value} ms`, inline: true }];
  return [{ name, value: name === 'Target' ? address(value) : value, inline: item.inline === true }];
}

function normalize(body: Json): ArrMessage {
  const event = slug(text(body.event));
  const title = text(body.title).trim();
  if (!event || !title) {
    throw new Error('An Uptime Kuma notification needs the custom body shown on the source page');
  }
  const message = cleanText(text(body.body).trim());
  const fields = list(body.fields).map(obj).flatMap(field);
  // Expiry notices come without a monitor status, so the custom body names them test.
  // The number of days is negative after the date.
  const days = /\bwill expire in (-?\d+) days?\b/i.exec(message)?.[1];
  if (event === 'test' && days !== undefined) {
    const expired = Number(days) < 0;
    return {
      event: 'expiry',
      severity: expired ? 'error' : 'warning',
      title: `Uptime Kuma: a certificate or domain ${expired ? 'has expired' : 'expires soon'}`,
      body: message,
      fields,
    };
  }
  const key = text(body.key);
  return {
    event,
    severity: Object.hasOwn(SEVERITY, event) ? SEVERITY[event]! : 'info',
    title,
    ...optional('body', message),
    fields,
    // Without a monitor the key has no number.
    ...optional('key', event !== 'test' && /^kuma-\d+$/.test(key) ? key : undefined),
  };
}

export default {
  id: 'uptime-kuma',
  name: 'Uptime Kuma',
  version: 1,
  parse: 'json',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/uptime-kuma.png' },
  // Kuma reports only changes, and not all of them: after maintenance a monitor can go down
  // again without an up in between, which would look like a repeat.
  onlyChanges: false,
  normalize({ body }) {
    return [normalize(obj(body))];
  },
  help:
    'In Uptime Kuma, open Settings, Notifications, and add one of type Webhook. Paste the webhook URL from ' +
    'this page, set Request Body to Custom Body, and paste the custom body below. Turn on Additional ' +
    'Headers and paste the headers below. Turn on Apply on all existing monitors, press Test, then ' +
    'save. Event names: monitor-down, monitor-up, monitor-pending, monitor-maintenance, expiry, and test.',
  snippets: [
    { label: 'Custom body', text: TEMPLATE },
    { label: 'Additional headers', text: '{"Content-Type": "application/json"}' },
  ],
  events: {
    'monitor-down': 'A monitor went down',
    'monitor-up': 'A monitor is up',
    'monitor-pending': 'A monitor failed and is being retried',
    'monitor-maintenance': 'A monitor is in maintenance',
    expiry: 'A certificate or domain expires soon, or has expired',
    test: 'Test message',
  },
  samples: [
    {
      name: 'monitor-down',
      body: {
        event: 'monitor-down',
        severity: 'error',
        title: 'Website is down',
        body: 'timeout of 48000ms exceeded',
        fields: [
          { name: 'Type', value: 'http', inline: true },
          { name: 'Ping', value: '-', inline: true },
          { name: 'Target', value: 'http://10.0.0.5:8080/' },
        ],
        key: 'kuma-1',
      },
    },
    {
      name: 'monitor-up',
      body: {
        event: 'monitor-up',
        severity: 'success',
        title: 'Website is up',
        body: '200 - OK',
        fields: [
          { name: 'Type', value: 'http', inline: true },
          { name: 'Ping', value: '23', inline: true },
          { name: 'Target', value: 'http://10.0.0.5:8080/' },
        ],
        key: 'kuma-1',
      },
    },
  ],
} satisfies AdapterDefinition;
