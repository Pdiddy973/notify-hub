import type { Severity } from './message.js';

export interface HubEvent {
  label: string;
  severity: Severity;
  // About updates; posted to the update channel when one is set.
  update?: true;
}

// Every alert the hub posts itself.
export const hubEvents: Record<string, HubEvent> = {
  'check-failed': { label: 'A self-check fails', severity: 'error' },
  'check-recovered': { label: 'A self-check works again', severity: 'success' },
  'source-silent': { label: 'A source with a heartbeat time has gone silent', severity: 'error' },
  'source-back': { label: 'A silent source sends again', severity: 'success' },
  'source-limit': { label: 'A source sends too many messages', severity: 'warning' },
  'discard-spike': { label: 'Many webhook requests are rejected', severity: 'warning' },
  'backup-failed': { label: 'A backup failed', severity: 'error' },
  'compact-failed': { label: 'Compacting the database failed', severity: 'warning' },
  restore: { label: 'A backup was restored, or restoring it failed', severity: 'success' },
  'update-available': { label: 'A new version is available', severity: 'info', update: true },
  'update-started': { label: 'An update starts', severity: 'info', update: true },
  'update-done': { label: 'An update is finished', severity: 'success', update: true },
  'update-skipped': { label: 'A scheduled update was skipped', severity: 'warning', update: true },
  'update-failed': { label: 'An update failed', severity: 'error', update: true },
  'update-rolled-back': { label: 'A failed update was rolled back', severity: 'error', update: true },
  rollback: { label: 'The hub was rolled back by hand', severity: 'success', update: true },
  'rollback-failed': { label: 'Rolling back failed', severity: 'error', update: true },
};

// Where an alert goes when no rule for the hub's alerts matches it.
export function defaultAlertChannel(
  event: string,
  channels: { alertChannelId: string | null; updateChannelId: string | null },
): string | null {
  const isUpdate = Object.hasOwn(hubEvents, event) && hubEvents[event]!.update;
  return (isUpdate ? channels.updateChannelId : null) ?? channels.alertChannelId;
}
