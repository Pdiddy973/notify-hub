import type { AdapterDefinition } from '../definition.js';
import { fields, obj, optional, text, type ArrMessage } from './_arr.js';

type Section = 'new' | 'cleared' | 'current';

function sectionOf(line: string): Section | undefined {
  if (/^new alerts?:$/i.test(line)) return 'new';
  if (/^the following alerts? ha(s|ve) been cleared:$/i.test(line)) return 'cleared';
  if (/^current alerts?:$/i.test(line)) return 'current';
  return undefined;
}

// The alerts under each heading. A bullet indented deeper than the first one of its section
// belongs to the alert above it, and any other line continues that alert.
function readAlerts(lines: string[]): Record<Section, string[]> {
  const alerts: Record<Section, string[]> = { new: [], cleared: [], current: [] };
  let section: Section | undefined;
  let indent = 0;
  for (const raw of lines) {
    const line = raw.trim();
    const next = sectionOf(line);
    if (next) {
      section = next;
      continue;
    }
    if (!section || !line) continue;
    const list = alerts[section];
    const depth = raw.length - raw.trimStart().length;
    const isBullet = line.startsWith('* ');
    if (isBullet && list.length === 0) indent = depth;
    if (isBullet && depth <= indent) list.push(line.slice(2).trim());
    else if (list.length)
      list.push(`${list.pop()}${isBullet ? `\n  - ${line.slice(2).trim()}` : ` ${line}`}`);
  }
  return alerts;
}

const ROUTINE =
  /\bupdates? (is|are) available\b|^Scrub of pool .* has (started|finished)\b(?!.*\berrors?\b)/is;
const SERIOUS =
  /\b(errors?|fail(s|ed|ing|ures?)?|degraded|fault(s|ed)?|offline|unavail(able)?|suspended|removed|unreadable|uncorrectable|unhealthy|not healthy|corrupt(ed|ion)?|critical)\b/i;

// The text carries no alert level, so it is judged by its words.
function levelOf(alert: string): 'info' | 'warning' | 'error' {
  const words = alert.replace(/\b(0|no) errors\b/gi, '');
  if (ROUTINE.test(words)) return 'info';
  return SERIOUS.test(words) ? 'error' : 'warning';
}

function worst(alerts: string[]): 'info' | 'warning' | 'error' {
  const levels = alerts.map(levelOf);
  return levels.includes('error') ? 'error' : levels.includes('warning') ? 'warning' : 'info';
}

const bullets = (alerts: string[]) => alerts.map((alert) => `- ${alert}`).join('\n');

// Discord cuts titles at 256 characters, so a longer alert is given in full in the body.
const MAX_HEADLINE = 180;
function headline(alert: string): string {
  const first = alert.split('\n')[0]!;
  return first.length > MAX_HEADLINE ? `${first.slice(0, MAX_HEADLINE)}…` : first;
}

// The alerts for the body, unless one alert fits in the title.
const details = (alerts: string[]) =>
  alerts.length > 1 ? bullets(alerts) : headline(alerts[0]!) === alerts[0] ? '' : alerts[0]!;

function normalize(raw: string): ArrMessage {
  const lines = raw.split(/\r?\n/);
  const named = /^TrueNAS @ (.+)$/.exec(lines[0]!.trim())?.[1];
  const host = named ?? 'TrueNAS';
  const { new: added, cleared, current } = readAlerts(lines);
  const active = fields(['Active alerts', String(current.length)]);

  if (added.length) {
    return {
      event: 'alert',
      severity: worst(added),
      title: added.length === 1 ? `${host}: ${headline(added[0]!)}` : `${host}: ${added.length} new alerts`,
      ...optional(
        'body',
        [details(added), cleared.length ? `Cleared:\n${bullets(cleared)}` : ''].filter(Boolean).join('\n\n'),
      ),
      fields: active,
    };
  }
  if (cleared.length) {
    return {
      event: 'alert-cleared',
      severity: worst(cleared) === 'info' ? 'debug' : 'success',
      title:
        cleared.length === 1
          ? `${host}, cleared: ${headline(cleared[0]!)}`
          : `${host}: ${cleared.length} alerts cleared`,
      ...optional('body', details(cleared)),
      fields: active,
    };
  }
  const rest = lines
    .slice(named ? 1 : 0)
    .map((line) => line.trim())
    .join('\n')
    .trim();
  if (rest === 'This is a test alert')
    return { event: 'test', severity: 'debug', title: `${host}: test alert` };
  return { event: 'message', severity: 'warning', title: `Message from ${host}`, ...optional('body', rest) };
}

// Reads the text TrueNAS sends to its Slack alert service.
export default {
  id: 'truenas',
  name: 'TrueNAS',
  version: 1,
  parse: 'json',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/truenas.png' },
  normalize({ body }) {
    const message = text(obj(body).text).trim();
    if (!message) throw new Error('A TrueNAS alert needs text');
    return [normalize(message)];
  },
  help:
    'In TrueNAS, open the alert settings, add an alert service of type Slack, and paste the webhook URL ' +
    'from this page. Then send a test alert. TrueNAS sends no alert level, so the hub judges it by the ' +
    'words: errors and failures are errors, updates and scrubs are info, the rest are warnings. Event ' +
    'names: alert, alert-cleared, test, and message.',
  events: {
    alert: 'New alerts',
    'alert-cleared': 'Alerts are over',
    message: 'Any other message',
    test: 'Test message',
  },
  samples: [
    {
      name: 'alert',
      body: {
        text:
          'TrueNAS @ nas  \n  \nNew alerts:\n\n  * Updates are available for 1 application: scrutiny\n\n' +
          'Current alerts:\n\n  * Updates are available for 1 application: scrutiny\n\n',
      },
    },
  ],
} satisfies AdapterDefinition;
