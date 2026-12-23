import type { AdapterDefinition } from '../definition.js';
import { baseUrl, fields, list, obj, optional, slug, text, type ArrMessage, type Json } from './_arr.js';

// Seerr notification types, with the title to use when the payload has no event text.
const TYPES: Record<string, { severity: ArrMessage['severity']; label: string }> = {
  MEDIA_PENDING: { severity: 'warning', label: 'New request' },
  MEDIA_APPROVED: { severity: 'info', label: 'Request approved' },
  MEDIA_AUTO_APPROVED: { severity: 'info', label: 'Request automatically approved' },
  MEDIA_AVAILABLE: { severity: 'success', label: 'Now available' },
  MEDIA_DECLINED: { severity: 'info', label: 'Request declined' },
  MEDIA_FAILED: { severity: 'error', label: 'Request failed' },
  ISSUE_CREATED: { severity: 'warning', label: 'New issue' },
  ISSUE_COMMENT: { severity: 'info', label: 'New comment on an issue' },
  ISSUE_RESOLVED: { severity: 'success', label: 'Issue resolved' },
  ISSUE_REOPENED: { severity: 'warning', label: 'Issue reopened' },
};

// A variable Seerr does not know stays in the payload as {{name}}.
const filled = (value: unknown) => {
  const result = text(value).trim();
  return /^\{\{.*\}\}$/.test(result) ? '' : result;
};

// Seerr shows the email address of a user without a name; only the part before the @ is posted.
const person = (value: unknown) => filled(value).replace(/@.*$/s, '');

const isId = (value: string) => /^\d+$/.test(value);

function link(app: string, media: Json, issueId: string): string | undefined {
  if (!app) return undefined;
  if (isId(issueId)) return `${app}/issues/${issueId}`;
  const [type, id] = [filled(media.media_type), filled(media.tmdb_id)];
  return ['movie', 'tv'].includes(type) && isId(id) ? `${app}/${type}/${id}` : undefined;
}

// The image address ends in null when the title has no poster.
function poster(value: unknown): string | undefined {
  const url = filled(value);
  return /^https:\/\//.test(url) && !/(null|undefined)$/.test(url) ? url : undefined;
}

function normalize(body: Json, config: Json): ArrMessage {
  const type = filled(body.notification_type);
  if (!type) throw new Error('A Seerr notification needs a notification_type');
  const subject = filled(body.subject);
  const message = filled(body.message);
  if (type === 'TEST_NOTIFICATION') {
    return { event: 'test', severity: 'debug', title: subject || 'Seerr test', ...optional('body', message) };
  }

  const known = Object.hasOwn(TYPES, type) ? TYPES[type] : undefined;
  const issue = obj(body.issue);
  const comment = obj(body.comment);
  const requestId = filled(obj(body.request).request_id);
  const issueId = filled(issue.issue_id);
  const issueType = filled(issue.issue_type).toLowerCase();
  const event = slug(type) || 'notification';
  return {
    event,
    severity: known?.severity ?? 'info',
    title: [filled(body.event) || known?.label || event, subject].filter(Boolean).join(': '),
    // For a comment, message holds the text of the issue itself.
    ...optional('body', filled(comment.comment_message) || message),
    fields: [
      ...fields(
        ['Requested by', person(obj(body.request).requested_by_username)],
        ['Comment by', person(comment.commented_by_username)],
        ['Reported by', person(issue.reported_by_username)],
        ['Issue type', issueType && issueType[0]!.toUpperCase() + issueType.slice(1)],
      ),
      ...list(body.extra)
        .map(obj)
        .filter((item) => filled(item.name))
        .flatMap((item) => fields([filled(item.name), filled(item.value)])),
    ],
    ...optional('url', link(baseUrl(body, config), obj(body.media), issueId)),
    ...optional('imageUrl', poster(body.image)),
    ...optional('key', issueId ? `issue:${issueId}` : requestId && `request:${requestId}`),
  };
}

// Reads Seerr's default webhook payload.
export default {
  id: 'seerr',
  name: 'Seerr',
  version: 1,
  parse: 'json',
  style: { icon: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/seerr.png' },
  config: {
    appUrl: {
      type: 'url',
      label: 'Seerr URL',
      default: '',
      help: 'Such as http://10.0.30.20:5055; messages link to the title or issue when set.',
    },
  },
  normalize({ body, config }) {
    return [normalize(obj(body), config)];
  },
  help:
    'In Seerr, open Settings, Notifications, Webhook. Turn on the agent, paste the webhook URL from this ' +
    'page, keep the default JSON payload, and tick the notification types you want. Press Test, then save. ' +
    'Event names: media-pending (a request waits for approval), media-approved, media-auto-approved, ' +
    'media-available, media-declined, media-failed, issue-created, issue-comment, issue-resolved, ' +
    'issue-reopened, and test.',
  events: {
    'media-pending': 'A request waits for approval',
    'media-approved': 'A request was approved',
    'media-auto-approved': 'A request was approved automatically',
    'media-available': 'A request is available',
    'media-declined': 'A request was declined',
    'media-failed': 'A request failed',
    'issue-created': 'An issue was reported',
    'issue-comment': 'A comment on an issue',
    'issue-resolved': 'An issue was resolved',
    'issue-reopened': 'An issue was reopened',
    test: 'Test message',
  },
  samples: [
    {
      name: 'media-available',
      body: {
        notification_type: 'MEDIA_AVAILABLE',
        event: 'Movie Request Now Available',
        subject: 'The Dog Stars (2026)',
        message: 'A pilot and his dog look for other survivors.',
        image: '',
        media: { media_type: 'movie', tmdb_id: '1', status: 'AVAILABLE' },
        request: { request_id: '1', requested_by_username: 'user1' },
        issue: null,
        comment: null,
        extra: [],
      },
    },
  ],
} satisfies AdapterDefinition;
