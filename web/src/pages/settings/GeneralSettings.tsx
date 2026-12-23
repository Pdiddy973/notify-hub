import type { SettingsInfo } from '@notify-hub/shared';
import { useEffect, useState } from 'react';
import { Button, ErrorBox, TextField } from '../../components/ui';
import { defaultHookBase } from '../../lib/queries';
import { fieldErrors, Group, useSaveSettings, WithSettings } from './parts';

function WebhookGroup({ settings }: { settings: SettingsInfo }) {
  const save = useSaveSettings();
  const [address, setAddress] = useState(settings.webhookBaseUrl ?? '');
  useEffect(() => setAddress(settings.webhookBaseUrl ?? ''), [settings.webhookBaseUrl]);
  const error = fieldErrors(save.error).webhookBaseUrl;
  const value = address.trim().replace(/\/+$/, '');

  return (
    <Group title="Webhook address" description="The start of every webhook URL on the Sources page.">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ webhookBaseUrl: value || null });
        }}
      >
        <TextField
          label="Address services use to reach the hub"
          value={address}
          onChange={(e) => {
            save.reset();
            setAddress(e.target.value);
          }}
          placeholder={defaultHookBase(settings.webhookPort)}
          error={error}
          spellCheck={false}
          hint={`Such as http://192.168.1.20:8080. Leave it empty to use ${defaultHookBase(settings.webhookPort)}.`}
        />
        {save.error && !error && <ErrorBox>{save.error.message}</ErrorBox>}
        <div className="flex items-center gap-2">
          <Button type="submit" disabled={save.isPending || value === (settings.webhookBaseUrl ?? '')}>
            Save
          </Button>
          {save.isSuccess && <span className="text-xs text-ok">Saved</span>}
        </div>
      </form>
    </Group>
  );
}

// A group with one number setting and its own Save button.
function NumberGroup({
  title,
  description,
  label,
  hint,
  name,
  settings,
}: {
  title: string;
  description: string;
  label: string;
  hint?: string;
  name: 'messageRetentionDays' | 'bodyLimitKb';
  settings: SettingsInfo;
}) {
  const save = useSaveSettings();
  const saved = String(settings[name]);
  const [value, setValue] = useState(saved);
  useEffect(() => setValue(saved), [saved]);
  const error = fieldErrors(save.error)[name];

  return (
    <Group title={title} description={description}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ [name]: Number(value) });
        }}
      >
        <TextField
          label={label}
          type="number"
          value={value}
          onChange={(e) => {
            save.reset();
            setValue(e.target.value);
          }}
          error={error}
          hint={hint}
        />
        {save.error && !error && <ErrorBox>{save.error.message}</ErrorBox>}
        <div className="flex items-center gap-2">
          <Button type="submit" disabled={save.isPending || value === saved}>
            Save
          </Button>
          {save.isSuccess && <span className="text-xs text-ok">Saved</span>}
        </div>
      </form>
    </Group>
  );
}

export function GeneralSettings() {
  return (
    <WithSettings>
      {(settings) => (
        <>
          <WebhookGroup settings={settings} />
          <NumberGroup
            title="Webhook size"
            description="Larger webhooks are refused. A change applies after the hub restarts."
            label="Largest webhook body (KB)"
            hint={`In use now: ${settings.activeBodyLimitKb} KB.`}
            name="bodyLimitKb"
            settings={settings}
          />
          <NumberGroup
            title="Message history"
            description="Older messages and their deliveries are deleted once an hour. A message still waiting to send is kept until it is sent."
            label="Keep messages for (days)"
            name="messageRetentionDays"
            settings={settings}
          />
        </>
      )}
    </WithSettings>
  );
}
