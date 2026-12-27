import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHubAlerts } from '../src/core/alerts.js';
import { createSettingsStore } from '../src/core/settings.js';
import { SendRefused, type DiscordSender } from '../src/discord/index.js';
import { createQueue } from '../src/queue/index.js';
import { createRedactor } from '../src/security/index.js';
import { CHANNEL_ID, createTestHub, type TestHub } from './support/hub.js';

describe('alerts sent past the queue', () => {
  const alert = { event: 'check-failed', severity: 'error', title: 'Queue' } as const;
  let hub: TestHub;
  beforeEach(() => {
    hub = createTestHub({ configured: false });
  });
  afterEach(() => hub.close());

  const setup = (error?: Error) => {
    const settings = createSettingsStore(hub.db);
    settings.updateHub({ alertChannelId: CHANNEL_ID });
    const alerts = createHubAlerts({
      db: hub.db,
      queue: createQueue(hub.db),
      settings,
      redact: createRedactor(),
    });
    const send = vi.fn<DiscordSender['send']>(async () => {
      if (error) throw error;
      return { messageId: 'discord-1' };
    });
    return { alerts, sender: { send } };
  };
  const statuses = () =>
    hub.db.listMessages({ limit: 9 }).flatMap(({ id }) => hub.db.listDeliveries(id).map((d) => d.status));

  it('are logged as sent', async () => {
    const { alerts, sender } = setup();
    expect(await alerts.postNow(alert, sender)).toBe(true);
    expect(statuses()).toEqual(['sent']);
  });

  it('are queued when Discord has a passing problem', async () => {
    const { alerts, sender } = setup(new Error('Discord answered 503'));
    expect(await alerts.postNow(alert, sender)).toBe(true);
    expect(statuses()).toEqual(['queued']);
  });

  it('are left to the caller to send again when the queue may be stuck', async () => {
    const { alerts, sender } = setup(new Error('Discord answered 503'));
    await expect(alerts.postNow(alert, sender, { callerRetries: true })).rejects.toThrow('503');
    expect(statuses()).toEqual(['failed']);
  });

  it('are not tried again when Discord refuses them for good', async () => {
    const { alerts, sender } = setup(new SendRefused('Missing Permissions'));
    expect(await alerts.postNow(alert, sender, { callerRetries: true })).toBe(true);
    expect(statuses()).toEqual(['failed']);
  });
});
