import type { ChangePasswordRequest, SettingsInfo } from '@notify-hub/shared';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button, ErrorBox, TextField } from '../../components/ui';
import { api } from '../../lib/api';
import { fieldErrors, Group, useSaveSettings, WithSettings } from './parts';

function PasswordGroup() {
  const [form, setForm] = useState<ChangePasswordRequest & { confirm: string }>({
    currentPassword: '',
    newPassword: '',
    confirm: '',
  });
  const change = useMutation({
    mutationFn: () =>
      api('/settings/password', {
        method: 'PUT',
        body: { currentPassword: form.currentPassword, newPassword: form.newPassword },
      }),
    onSuccess: () => setForm({ currentPassword: '', newPassword: '', confirm: '' }),
  });
  const fields = fieldErrors(change.error);
  const mismatch = form.confirm.length > 0 && form.confirm !== form.newPassword;
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => {
    change.reset();
    setForm((f) => ({ ...f, [key]: e.target.value }));
  };

  return (
    <Group title="Admin password" description="Changing it logs out every other browser.">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!mismatch) change.mutate();
        }}
      >
        {change.error && !Object.keys(fields).length && <ErrorBox>{change.error.message}</ErrorBox>}
        {change.isSuccess && (
          <p className="text-sm text-ok">Password changed. Every other session was logged out.</p>
        )}
        <TextField
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={form.currentPassword}
          onChange={set('currentPassword')}
          error={fields.currentPassword}
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          value={form.newPassword}
          onChange={set('newPassword')}
          error={fields.newPassword}
          hint="At least 8 characters."
        />
        <TextField
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          value={form.confirm}
          onChange={set('confirm')}
          error={mismatch ? 'The passwords do not match' : undefined}
        />
        <Button
          type="submit"
          disabled={change.isPending || mismatch || !form.currentPassword || !form.newPassword}
        >
          Change password
        </Button>
      </form>
    </Group>
  );
}

function ProxyGroup({ settings }: { settings: SettingsInfo }) {
  const save = useSaveSettings();
  const saved = settings.trustedProxies.join('\n');
  const [text, setText] = useState(saved);
  useEffect(() => setText(saved), [saved]);
  const error = Object.entries(fieldErrors(save.error)).find(([path]) =>
    path.startsWith('trustedProxies'),
  )?.[1];
  const ranges = text
    .split(/[\s,]+/)
    .map((range) => range.trim())
    .filter(Boolean);

  return (
    <Group
      title="Trusted proxies"
      description={
        <>
          <p>
            Addresses of reverse proxies or tunnels in front of the hub, such as Caddy, or 127.0.0.1 for
            cloudflared on this LXC. One per line; ranges can be at most /24 (IPv6 /64).
          </p>
          <p>
            For requests from these, the hub uses the client address, HTTPS, and host name the proxy forwards,
            so login blocks and the Discarded log name the real client.
          </p>
          <p>
            List only proxies you run that add the client address themselves, as Caddy and cloudflared do:
            anything at these addresses can claim any client address.
          </p>
        </>
      }
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({ trustedProxies: ranges });
        }}
      >
        <label htmlFor="trusted-proxies" className="sr-only">
          Trusted proxies
        </label>
        <textarea
          id="trusted-proxies"
          rows={3}
          value={text}
          onChange={(e) => {
            save.reset();
            setText(e.target.value);
          }}
          placeholder={'192.168.1.30\n127.0.0.1'}
          spellCheck={false}
          className={`w-full rounded border bg-page px-3 py-2 font-mono text-xs text-ink focus:border-accent focus:outline-none ${
            error ? 'border-bad' : 'border-line'
          }`}
        />
        {error && <p className="text-sm text-bad">{error}</p>}
        {save.error && !error && <ErrorBox>{save.error.message}</ErrorBox>}
        <div className="flex items-center gap-2">
          <Button type="submit" disabled={save.isPending || ranges.join('\n') === saved}>
            Save
          </Button>
          {save.isSuccess && <span className="text-xs text-ok">Saved</span>}
        </div>
      </form>
    </Group>
  );
}

export function SecuritySettings() {
  return (
    <WithSettings>
      {(settings) => (
        <>
          <PasswordGroup />
          <ProxyGroup settings={settings} />
        </>
      )}
    </WithSettings>
  );
}
