import type { AdapterDefinition } from '../definition.js';
import { obj, optional, text } from './_arr.js';

// Apprise notification types.
const SEVERITY = { info: 'info', success: 'success', warning: 'warning', failure: 'error' } as const;

const isType = (value: string): value is keyof typeof SEVERITY => Object.hasOwn(SEVERITY, value);

// Download Completed becomes download-completed.
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

// Reads the JSON that SABnzbd sends through Apprise's json:// target.
export default {
  id: 'sabnzbd',
  name: 'SABnzbd',
  version: 1,
  parse: 'json',
  normalize({ body }) {
    const data = obj(body);
    const title = text(data.title).trim();
    const message = text(data.message).trim();
    const type = text(data.type).toLowerCase();
    if (!title && !message) throw new Error('A SABnzbd notification needs a title or a message');
    const severity = isType(type) ? SEVERITY[type] : 'info';

    // General notices are titled with the app's name and say what happened in the message.
    if (!title || title === 'SABnzbd') {
      const finished = message === 'Queue finished';
      return [
        {
          event: finished ? 'queue-finished' : 'notification',
          severity,
          title: finished ? message : 'SABnzbd',
          ...(finished ? {} : optional('body', message)),
        },
      ];
    }
    return [{ event: slug(title) || 'notification', severity, title, ...optional('body', message) }];
  },
  help:
    'In SABnzbd, open Config, Notifications, and turn on Apprise. Paste the webhook URL from this page as ' +
    'the Apprise URL with http:// changed to json://, tick the notifications you want, save, and press ' +
    'the test button. Event names: download-completed, queue-finished, and the notification title in ' +
    'lowercase with dashes for anything else.',
  samples: [
    {
      name: 'download-completed',
      body: {
        version: '1.0',
        title: 'Download Completed',
        message: 'The.Witcher.S03E04.1080p.NF.WEB-DL.DDPA5.1.H.264-NTb',
        attachments: [],
        type: 'success',
      },
    },
    {
      name: 'queue-finished',
      body: { version: '1.0', title: 'SABnzbd', message: 'Queue finished', attachments: [], type: 'info' },
    },
  ],
} satisfies AdapterDefinition;
