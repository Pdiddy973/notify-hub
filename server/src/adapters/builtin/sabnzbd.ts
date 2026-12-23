import type { AdapterDefinition } from '../definition.js';
import { obj, optional, slug, text } from './_arr.js';

// Apprise notification types.
const SEVERITY = { info: 'info', success: 'success', warning: 'warning', failure: 'error' } as const;

const isType = (value: string): value is keyof typeof SEVERITY => Object.hasOwn(SEVERITY, value);

// Steps of every download, kept out of the way of its result.
const STEPS = ['nzb-added-to-queue', 'post-processing'];

// Reads the JSON that SABnzbd sends through Apprise's json:// target.
export default {
  id: 'sabnzbd',
  name: 'SABnzbd',
  version: 1,
  parse: 'json',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/sabnzbd.png' },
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
    const event = slug(title) || 'notification';
    return [
      {
        event,
        severity: severity === 'info' && STEPS.includes(event) ? 'debug' : severity,
        title,
        ...optional('body', message),
      },
    ];
  },
  help:
    'In SABnzbd, open Config, Notifications, and turn on Apprise. Paste the webhook URL from this page as ' +
    'the Apprise URL with http:// changed to json://, tick the notifications you want, save, and press ' +
    'the test button. Event names: download-completed, download-failed, queue-finished, update-available, nzb-added-to-queue and ' +
    'post-processing (both debug), notification (started or shutting down), and the notification title in ' +
    'lowercase with dashes for anything else.',
  events: {
    'download-completed': 'A download finished',
    'download-failed': 'A download failed',
    'queue-finished': 'The queue is empty',
    'nzb-added-to-queue': 'A download was added',
    'post-processing': 'Unpacking or repairing',
    'update-available': 'A new version is out',
    notification: 'Started, stopped, and other notices',
  },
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
