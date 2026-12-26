import type { SettingsInfo } from '@notify-hub/shared';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { defaultHookBase, keys } from '../../lib/queries';
import { Group, NumberRow, numberIn, SettingsForm, TextRow, useSettingsForm, WithSettings } from './parts';

function GeneralForm({ settings }: { settings: SettingsInfo }) {
  const queryClient = useQueryClient();
  const form = useSettingsForm({
    saved: {
      webhookBaseUrl: settings.webhookBaseUrl ?? '',
      bodyLimitKb: String(settings.bodyLimitKb),
      sourceLimitPerMinute: String(settings.sourceLimitPerMinute),
      messageRetentionDays: String(settings.messageRetentionDays),
    },
    submit: (values) =>
      api<SettingsInfo>('/settings', {
        method: 'PUT',
        body: {
          webhookBaseUrl: values.webhookBaseUrl.trim().replace(/\/+$/, '') || null,
          bodyLimitKb: numberIn(values.bodyLimitKb),
          sourceLimitPerMinute: numberIn(values.sourceLimitPerMinute),
          messageRetentionDays: numberIn(values.messageRetentionDays),
        },
      }),
    onSaved: (data) => queryClient.setQueryData(keys.settings, data),
  });
  const { values, errors, set } = form;
  const pendingLimit = settings.bodyLimitKb !== settings.activeBodyLimitKb;

  return (
    <SettingsForm form={form}>
      <Group title="Webhooks">
        <TextRow
          label="Webhook address"
          hint={`How services reach the hub; every webhook URL starts with it. Empty uses ${defaultHookBase(settings.webhookPort)}.`}
          value={values.webhookBaseUrl}
          onChange={set('webhookBaseUrl')}
          placeholder={defaultHookBase(settings.webhookPort)}
          error={errors.webhookBaseUrl}
        />
        <NumberRow
          label="Largest webhook"
          hint={`Applies after the hub restarts.${pendingLimit ? ` In use now: ${settings.activeBodyLimitKb} KB.` : ''}`}
          unit="KB"
          value={values.bodyLimitKb}
          onChange={set('bodyLimitKb')}
          error={errors.bodyLimitKb}
        />
        <NumberRow
          label="Webhooks per source"
          hint="More than this from one source, or ten times this in an hour, are refused and counted on the Discarded page, which stops a service in a loop. 0 is no limit."
          unit="per minute"
          value={values.sourceLimitPerMinute}
          onChange={set('sourceLimitPerMinute')}
          error={errors.sourceLimitPerMinute}
        />
      </Group>
      <Group title="Message history">
        <NumberRow
          label="Keep messages for"
          hint="Older messages are deleted once an hour, except those still waiting to send."
          unit="days"
          value={values.messageRetentionDays}
          onChange={set('messageRetentionDays')}
          error={errors.messageRetentionDays}
        />
      </Group>
    </SettingsForm>
  );
}

export function GeneralSettings() {
  return <WithSettings>{(settings) => <GeneralForm settings={settings} />}</WithSettings>;
}
