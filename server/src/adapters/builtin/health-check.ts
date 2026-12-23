import type { AdapterDefinition } from '../definition.js';
import { fields, obj, text } from './_arr.js';

const SEVERITY = { ok: 'success', warn: 'warning', fail: 'error' } as const;

const isStatus = (value: string): value is keyof typeof SEVERITY => Object.hasOwn(SEVERITY, value);
const show = (value: unknown) => (typeof value === 'boolean' ? String(value) : text(value));

// Accepts the fixed format of scripts/notify-check.sh.
export default {
  id: 'health-check',
  name: 'Health check',
  version: 1,
  parse: 'json',
  onlyChanges: true,
  normalize({ body }) {
    const result = obj(body);
    const host = text(result.host).trim();
    const check = text(result.check).trim();
    const status = text(result.status).trim().toLowerCase();
    if (!host || !check) throw new Error('A health check needs host and check');
    if (!isStatus(status)) throw new Error('status must be ok, warn, or fail');
    const message = text(result.message);
    const value = text(result.value);
    const unit = text(result.unit);
    return [
      {
        event: 'health-check',
        severity: SEVERITY[status],
        title: `${host} · ${check}`,
        ...(message ? { body: message } : {}),
        fields: fields(
          ['Status', status],
          ['Value', value && (unit === '%' || !unit ? `${value}${unit}` : `${value} ${unit}`)],
          ...Object.entries(obj(result.details)).map(([name, detail]): [string, string] => [
            name,
            show(detail),
          ]),
        ),
        key: `${host}|${check}`,
      },
    ];
  },
  help:
    'Copy the script from this page to the machine as /opt/notify-check.sh, make it executable, and edit ' +
    'the list of checks at the bottom. Run it every 5 minutes from cron: */5 * * * * /opt/notify-check.sh. ' +
    'It needs bash, curl, and jq. Any other script can post the same JSON: host, check, and status (ok, ' +
    'warn, or fail), and optionally message, value, unit, and details. Event name: health-check.',
  events: {
    'health-check': 'The result of a check',
  },
  samples: [
    {
      name: 'warn',
      body: {
        host: 'nas',
        check: 'disk /',
        status: 'warn',
        message: '/ is at 84%',
        value: 84,
        unit: '%',
      },
    },
    { name: 'ok', body: { host: 'nas', check: 'backup', status: 'ok', message: 'Backup finished' } },
  ],
} satisfies AdapterDefinition;
