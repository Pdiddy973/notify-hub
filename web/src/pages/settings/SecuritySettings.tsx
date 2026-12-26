import type { SettingsInfo } from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, ErrorBox } from '../../components/ui';
import { api, ApiRequestError, errorMessage } from '../../lib/api';
import { keys } from '../../lib/queries';
import { Group, SettingsForm, TextAreaRow, TextRow, useSettingsForm, WithSettings } from './parts';
import { useUnsaved } from './unsaved';

const emptyPasswords = { currentPassword: '', newPassword: '', confirm: '' };

function PasswordGroup() {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(emptyPasswords);
  const close = () => {
    setForm(emptyPasswords);
    setOpen(false);
  };
  const change = useMutation({
    mutationFn: () =>
      api('/settings/password', {
        method: 'PUT',
        body: { currentPassword: form.currentPassword, newPassword: form.newPassword },
      }),
    onSuccess: close,
  });
  useUnsaved(Object.values(form).some(Boolean));
  const fields = change.error instanceof ApiRequestError ? change.error.fieldErrors() : {};
  const mismatch = form.confirm.length > 0 && form.confirm !== form.newPassword;
  const set = (key: keyof typeof form) => (value: string) => {
    change.reset();
    setForm((f) => ({ ...f, [key]: value }));
  };

  return (
    <Group
      title="Admin password"
      description="Changing it logs out every other browser."
      actions={
        !open && (
          <Button
            variant="secondary"
            onClick={() => {
              change.reset();
              setOpen(true);
            }}
          >
            Change password
          </Button>
        )
      }
    >
      {change.isSuccess && (
        <p role="status" className="text-sm text-ok">
          Password changed. Every other session was logged out.
        </p>
      )}
      {open && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            change.mutate();
          }}
        >
          <TextRow
            label="Current password"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={form.currentPassword}
            onChange={set('currentPassword')}
            error={fields.currentPassword}
          />
          <TextRow
            label="New password"
            hint="At least 8 characters."
            type="password"
            autoComplete="new-password"
            value={form.newPassword}
            onChange={set('newPassword')}
            error={fields.newPassword}
          />
          <TextRow
            label="Confirm new password"
            type="password"
            autoComplete="new-password"
            value={form.confirm}
            onChange={set('confirm')}
            error={mismatch ? 'The passwords do not match' : undefined}
          />
          {change.error && !Object.keys(fields).length && <ErrorBox>{errorMessage(change.error)}</ErrorBox>}
          <div className="mt-2 flex gap-2">
            <Button
              type="submit"
              disabled={
                change.isPending ||
                !form.currentPassword ||
                !form.newPassword ||
                form.confirm !== form.newPassword
              }
            >
              Change password
            </Button>
            <Button
              variant="ghost"
              disabled={change.isPending}
              onClick={() => {
                change.reset();
                close();
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Group>
  );
}

function SecurityForm({ settings }: { settings: SettingsInfo }) {
  const queryClient = useQueryClient();
  const form = useSettingsForm({
    saved: {
      trustedProxies: settings.trustedProxies.join('\n'),
      redactTerms: settings.redactTerms.join('\n'),
    },
    // Only the edited list is sent, so the other one keeps a change made in another window.
    submit: (_values, { trustedProxies, redactTerms }) =>
      api<SettingsInfo>('/settings', {
        method: 'PUT',
        body: {
          ...(trustedProxies === undefined
            ? {}
            : { trustedProxies: trustedProxies.split(/[\s,]+/).filter(Boolean) }),
          ...(redactTerms === undefined
            ? {}
            : {
                redactTerms: redactTerms
                  .split(/[\n,]+/)
                  .map((term) => term.trim())
                  .filter(Boolean),
              }),
        },
      }),
    onSaved: (data) => queryClient.setQueryData(keys.settings, data),
  });
  // Errors name the entry, such as trustedProxies.1.
  const errorOf = (field: string) =>
    Object.entries(form.errors).find(([path]) => path.startsWith(field))?.[1];
  return (
    <SettingsForm form={form}>
      <Group
        title="Trusted proxies"
        description="For requests through these, the hub uses the client address, HTTPS, and host name the proxy forwards."
      >
        <TextAreaRow
          label="Proxy addresses"
          hint="Such as Caddy. One per line; ranges up to /24 (IPv6 /64). List only proxies you run that add the client address themselves, as Caddy does: anything at these addresses can claim any client address."
          rows={4}
          value={form.values.trustedProxies}
          onChange={form.set('trustedProxies')}
          placeholder={'192.168.1.30\n127.0.0.1'}
          error={errorOf('trustedProxies')}
        />
      </Group>
      <Group
        title="Masked fields"
        description="Headers and fields whose name contains authorization, cookie, password, passwd, secret, token, api key, private key, or credential are always masked before a message is stored."
      >
        <TextAreaRow
          label="More fields to mask"
          hint="Words in the names of other fields, one per line. Adapters get the masked value too, so the Discord message shows [redacted] with a short code instead. The code is the same for the same value, so two machines can still be told apart. Messages already in the log stay as they are."
          rows={4}
          value={form.values.redactTerms}
          onChange={form.set('redactTerms')}
          placeholder={'email\nserial number'}
          error={errorOf('redactTerms')}
        />
      </Group>
    </SettingsForm>
  );
}

export function SecuritySettings() {
  return (
    <WithSettings>
      {(settings) => (
        <>
          <PasswordGroup />
          <SecurityForm settings={settings} />
        </>
      )}
    </WithSettings>
  );
}
