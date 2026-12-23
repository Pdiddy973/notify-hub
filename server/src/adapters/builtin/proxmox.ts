import type { AdapterDefinition } from '../definition.js';
import { fields, obj, optional, slug, text, type ArrMessage, type Json } from './_arr.js';

// Proxmox severities; system mail arrives as unknown.
const SEVERITY = {
  info: 'info',
  notice: 'info',
  warning: 'warning',
  error: 'error',
  unknown: 'info',
} as const;

const isSeverity = (value: string): value is keyof typeof SEVERITY => Object.hasOwn(SEVERITY, value);

const MAX_BODY = 1500;
const clip = (value: string) => (value.length > MAX_BODY ? `${value.slice(0, MAX_BODY)}…` : value);

interface Guest {
  id: string;
  name: string;
  ok: boolean;
  time: string;
}

// The rows of the table in a vzdump report: VMID, name, status, time, size, and file.
function backupGuests(message: string): Guest[] {
  return message.split('\n').flatMap((line) => {
    const [id = '', name = '', status = '', time = ''] = line.trim().split(/\s{2,}/);
    if (!/^\d+$/.test(id) || !/^(ok|err)$/.test(status)) return [];
    return [{ id, name, ok: status === 'ok', time }];
  });
}

function backup(host: string, message: string, severity: ArrMessage['severity']): ArrMessage {
  const guests = backupGuests(message);
  const failed = guests.filter((guest) => !guest.ok);
  const bad = failed.length > 0 || severity === 'error';
  const total = (label: string) => new RegExp(`^${label}: (.+)$`, 'm').exec(message)?.[1]?.trim() ?? '';
  const result = failed.length
    ? `${failed.length} of ${guests.length} guests failed`
    : bad
      ? 'failed'
      : guests.length
        ? `${guests.length} ${guests.length === 1 ? 'guest' : 'guests'} OK`
        : 'finished';
  const detail = failed.length
    ? failed.map(({ id, name, time }) => `${id} ${name}: failed after ${time}`).join('\n')
    : bad
      ? clip(message)
      : '';
  return {
    event: 'backup',
    severity: bad ? 'error' : severity === 'warning' ? 'warning' : 'success',
    title: `Backup on ${host}: ${result}`,
    ...optional('body', detail),
    fields: fields(['Time', total('Total running time')], ['Size', total('Total size')]),
  };
}

const linesOf = (message: string, label: string) =>
  [...message.matchAll(new RegExp(`^[ \\t]*${label}:[ \\t]*(\\S.*)$`, 'gm'))].map((match) =>
    match[1]!.trim(),
  );

// System mail has no severity, so disk trouble is read from the ZFS report or the SMART title.
function diskHealth(title: string, message: string): { severity?: 'warning' | 'error'; states: string[] } {
  if (/^SMART error/i.test(title))
    return { states: [], ...(/EmailTest/i.test(title) ? {} : { severity: 'error' }) };
  if (!/^ZFS\b/.test(title) && linesOf(message, 'pool').length === 0) return { states: [] };
  const states = [...new Set(linesOf(message, 'state'))];
  const broken =
    /\bfault/i.test(title) ||
    states.some((state) => state !== 'ONLINE') ||
    linesOf(message, 'errors').some((line) => !/^No known data errors/i.test(line));
  if (broken) return { severity: 'error', states };
  const suspect = linesOf(message, 'status').some((line) =>
    /error|corrupt|fail|unavail|degraded/i.test(line),
  );
  return { states, ...(suspect ? { severity: 'warning' } : {}) };
}

function normalize(body: Json): ArrMessage {
  const title = text(body.title).trim();
  const message = text(body.message).trim();
  if (!title && !message) throw new Error('A Proxmox notification needs a title or a message');
  const given = text(body.severity).toLowerCase();
  const severity = isSeverity(given) ? SEVERITY[given] : 'info';
  const meta = obj(body.fields);
  const host = text(meta.hostname) || 'Proxmox';
  const type = text(meta.type);

  if (type === 'vzdump') return backup(host, message, severity);

  // A returned email quotes addresses and headers, so only the fact is passed on.
  if (type === 'system-mail' && /^Undelivered Mail/i.test(title)) {
    return {
      event: 'mail-returned',
      severity: 'warning',
      title: `${host} could not deliver an email`,
      body: 'The returned email is in the hub log.',
    };
  }

  const disk = diskHealth(title, message);
  return {
    event: slug(type) || 'notification',
    severity: severity === 'error' ? severity : (disk.severity ?? severity),
    title: title || `Message from ${host}`,
    ...optional('body', clip(message)),
    fields: fields(['Host', text(meta.hostname)], ['Pool state', disk.states.join(', ')]),
  };
}

export default {
  id: 'proxmox',
  name: 'Proxmox',
  version: 1,
  parse: 'json',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/proxmox.png' },
  normalize({ body }) {
    return [normalize(obj(body))];
  },
  help:
    'In Proxmox, open Datacenter, Notifications, and add a Webhook target: method POST, the webhook URL ' +
    'from this page, the header Content-Type with the value application/json, and this body: ' +
    '{ "title": "{{ escape title }}", "message": "{{ escape message }}", "severity": "{{ severity }}", ' +
    '"fields": {{ json fields }} }. Then add the target to a notification matcher. Event names: backup, ' +
    'system-mail, mail-returned, and the Proxmox notification type for anything else.',
  events: {
    backup: 'A backup job finished',
    'system-mail': 'Mail from the system, such as disk health',
    'mail-returned': 'An email could not be delivered',
  },
  samples: [
    {
      name: 'backup',
      body: {
        title: 'vzdump backup status (pve.example.com): backup successful',
        message:
          '\nDetails\n=======\nVMID    Name        Status    Time      Size         Filename\n' +
          '110     media       ok        6m 59s    45.89 GiB    /mnt/dump/vzdump-lxc-110.tar.zst\n\n' +
          'Total running time: 6m 59s\nTotal size: 45.89 GiB\n',
        severity: 'info',
        fields: { hostname: 'pve', type: 'vzdump' },
      },
    },
  ],
} satisfies AdapterDefinition;
