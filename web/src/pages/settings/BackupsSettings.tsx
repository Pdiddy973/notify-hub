import type {
  BackupInfo,
  BackupKind,
  BackupList,
  BackupSettings,
  CompactResult,
  RestoreStarted,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Badge,
  Button,
  ConfirmDialog,
  ErrorBox,
  fieldClass,
  Notice,
  RestartOverlay,
} from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { formatBytes, formatFull, formatTime } from '../../lib/format';
import { keys, useBackups } from '../../lib/queries';
import {
  Group,
  Groups,
  Loading,
  numberIn,
  NumberRow,
  SettingsForm,
  ToggleRow,
  useSettingsForm,
} from './parts';
import { ScheduleRows } from './ScheduleRows';
import { TransferGroup } from './TransferGroup';

const kindLabel: Record<BackupKind, string> = {
  scheduled: 'Scheduled',
  manual: 'Manual',
  'pre-update': 'Before update',
  'pre-restore': 'Before restore',
};

const toValues = (settings: BackupSettings) => ({
  scheduleEnabled: settings.scheduleEnabled,
  schedule: settings.schedule,
  timezone: settings.timezone ?? '',
  keepScheduled: String(settings.keepScheduled),
  keepPreUpdate: String(settings.keepPreUpdate),
  keepManual: String(settings.keepManual),
  compactAfterBackup: settings.compactAfterBackup,
  compactThresholdPercent: String(settings.compactThresholdPercent),
});

function BackupForm({ data }: { data: BackupList }) {
  const queryClient = useQueryClient();
  const form = useSettingsForm({
    saved: toValues(data.settings),
    submit: (values) =>
      api<BackupSettings>('/backups/settings', {
        method: 'PUT',
        body: {
          scheduleEnabled: values.scheduleEnabled,
          schedule: values.schedule.trim(),
          timezone: values.timezone.trim() || null,
          keepScheduled: numberIn(values.keepScheduled),
          keepPreUpdate: numberIn(values.keepPreUpdate),
          keepManual: numberIn(values.keepManual),
          compactAfterBackup: values.compactAfterBackup,
          compactThresholdPercent: numberIn(values.compactThresholdPercent),
        } satisfies Record<keyof BackupSettings, unknown>,
      }),
    onSaved: (settings) => {
      queryClient.setQueryData<BackupList>(keys.backups, (list) => list && { ...list, settings });
      void queryClient.invalidateQueries({ queryKey: keys.backups });
    },
  });
  const { values, errors, set } = form;
  const { database } = data;
  const share = database.size > 0 ? Math.round((database.reclaimable / database.size) * 100) : 0;

  return (
    <SettingsForm form={form}>
      <Group title="Schedule">
        <ToggleRow
          label="Back up on a schedule"
          checked={values.scheduleEnabled}
          onChange={set('scheduleEnabled')}
        />
        {values.scheduleEnabled && (
          <ScheduleRows
            expression={values.schedule}
            timezone={values.timezone}
            serverTimezone={data.serverTimezone}
            onExpression={set('schedule')}
            onTimezone={set('timezone')}
            expressionError={errors.schedule}
            timezoneError={errors.timezone}
          />
        )}
      </Group>
      <Group
        title="How many to keep"
        description="Backups taken before a restore stay until you delete them, and one a pending update needs is never removed."
      >
        <NumberRow
          label="Scheduled"
          min={1}
          value={values.keepScheduled}
          onChange={set('keepScheduled')}
          error={errors.keepScheduled}
        />
        <NumberRow
          label="Before an update"
          min={1}
          value={values.keepPreUpdate}
          onChange={set('keepPreUpdate')}
          error={errors.keepPreUpdate}
        />
        <NumberRow
          label="Manual"
          hint="0 keeps them until you delete them."
          min={0}
          value={values.keepManual}
          onChange={set('keepManual')}
          error={errors.keepManual}
        />
      </Group>
      <Group
        title="Database"
        description={
          <>
            {formatBytes(database.size)}, of which {formatBytes(database.reclaimable)} ({share}%) is free
            space left by deleted messages.{' '}
            {database.lastCompaction
              ? `Last compacted ${formatTime(database.lastCompaction.at)}, from ${formatBytes(database.lastCompaction.before)} to ${formatBytes(database.lastCompaction.after)}.`
              : 'Never compacted.'}
          </>
        }
        actions={<CompactNow busy={Boolean(data.maintenance.busy)} />}
      >
        <ToggleRow
          label="Compact after a scheduled backup"
          hint="Only when at least 10 MB is free."
          checked={values.compactAfterBackup}
          onChange={set('compactAfterBackup')}
        />
        {values.compactAfterBackup && (
          <NumberRow
            label="Compact when free space reaches"
            unit="%"
            min={5}
            max={90}
            value={values.compactThresholdPercent}
            onChange={set('compactThresholdPercent')}
            error={errors.compactThresholdPercent}
          />
        )}
      </Group>
    </SettingsForm>
  );
}

function CompactNow({ busy }: { busy: boolean }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const compact = useMutation({
    mutationFn: () => api<CompactResult>('/backups/compact', { method: 'POST' }),
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: keys.backups });
    },
  });
  return (
    <>
      {compact.isSuccess && (
        <span role="status" className="text-sm text-ok">
          Compacted
        </span>
      )}
      <Button variant="secondary" onClick={() => setConfirming(true)} disabled={busy}>
        Compact now
      </Button>
      <ConfirmDialog
        open={confirming}
        title="Compact the database?"
        busy={compact.isPending}
        error={errorMessage(compact.error)}
        onAccept={() => compact.mutate()}
        onCancel={() => {
          compact.reset();
          setConfirming(false);
        }}
      >
        <p>A manual backup is taken first. Then the database is rewritten without its free space.</p>
        <p>
          Webhooks and deliveries wait while it runs, usually a second or two. Nothing is lost; senders get
          their answer a little later.
        </p>
      </ConfirmDialog>
    </>
  );
}

function BackUpNow({ busy }: { busy?: string }) {
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const create = useMutation({
    mutationFn: () => api<BackupInfo>('/backups', { method: 'POST', body: note.trim() ? { note } : {} }),
    onSuccess: () => {
      setNote('');
      void queryClient.invalidateQueries({ queryKey: keys.backups });
    },
  });
  return (
    <div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <input
          aria-label="Note for the backup"
          value={note}
          maxLength={200}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Note (optional)"
          className={`${fieldClass} min-w-48 max-w-md flex-1`}
        />
        <Button type="submit" disabled={create.isPending || Boolean(busy)}>
          {create.isPending ? 'Backing up…' : 'Back up now'}
        </Button>
      </form>
      {busy && !create.isPending && <p className="mt-2 text-xs text-muted">Busy: {busy}</p>}
      {create.error && (
        <div className="mt-2">
          <ErrorBox>{errorMessage(create.error)}</ErrorBox>
        </div>
      )}
      {create.isSuccess && <p className="mt-2 text-xs text-ok">Backup {create.data.name} created.</p>}
    </div>
  );
}

function BackupTable({ data, onRestored }: { data: BackupList; onRestored: () => void }) {
  const queryClient = useQueryClient();
  const [restoring, setRestoring] = useState<BackupInfo>();
  const [deleting, setDeleting] = useState<BackupInfo>();
  const restore = useMutation({
    mutationFn: (name: string) =>
      api<RestoreStarted>(`/backups/${encodeURIComponent(name)}/restore`, { method: 'POST' }),
    onSuccess: () => {
      setRestoring(undefined);
      onRestored();
    },
  });
  const remove = useMutation({
    mutationFn: (name: string) => api(`/backups/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    onSuccess: () => {
      setDeleting(undefined);
      void queryClient.invalidateQueries({ queryKey: keys.backups });
    },
  });
  const blocked = data.maintenance.restoreBlocked;

  return (
    <div className="overflow-x-auto rounded border border-line">
      {blocked && (
        <div className="p-3">
          <Notice>Restore is not available: {blocked}</Notice>
        </div>
      )}
      <table className="w-full text-sm">
        <thead className="border-b border-line text-left text-xs tracking-wide text-muted uppercase">
          <tr>
            <th className="px-3 py-2 font-semibold">Created</th>
            <th className="px-3 py-2 font-semibold">Kind</th>
            <th className="px-3 py-2 font-semibold">Version</th>
            <th className="px-3 py-2 font-semibold">Schema</th>
            <th className="px-3 py-2 font-semibold">Size</th>
            <th className="px-3 py-2 font-semibold">Note</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {data.backups.length === 0 && (
            <tr>
              <td colSpan={7} className="px-3 py-6 text-center text-muted">
                No backups yet.
              </td>
            </tr>
          )}
          {data.backups.map((backup) => {
            const newer = backup.schema > data.schema;
            return (
              <tr key={backup.name} className="border-b border-line/50 last:border-0">
                <td className="px-3 py-2 whitespace-nowrap" title={formatFull(backup.createdAt)}>
                  {formatTime(backup.createdAt)}
                </td>
                <td className="px-3 py-2">
                  <span className="flex flex-wrap items-center gap-1">
                    <Badge>{kindLabel[backup.kind]}</Badge>
                    {backup.protected && <Badge tone="warn">Needed by update</Badge>}
                  </span>
                </td>
                <td className="px-3 py-2">{backup.version}</td>
                <td className="px-3 py-2">
                  {backup.schema}
                  {newer && (
                    <span className="ml-1">
                      <Badge tone="bad">newer</Badge>
                    </span>
                  )}
                </td>
                <td className="px-3 py-2 whitespace-nowrap">{formatBytes(backup.size)}</td>
                <td className="max-w-64 truncate px-3 py-2 text-muted" title={backup.note}>
                  {backup.note}
                </td>
                <td className="px-3 py-2">
                  <div className="flex justify-end gap-1">
                    <a
                      href={`/api/backups/${encodeURIComponent(backup.name)}/download`}
                      download
                      className="rounded px-3 py-1.5 text-sm text-muted hover:bg-raised hover:text-ink"
                    >
                      Download
                    </a>
                    <Button
                      variant="ghost"
                      disabled={Boolean(blocked) || newer}
                      title={newer ? 'This backup comes from a newer version' : undefined}
                      onClick={() => setRestoring(backup)}
                    >
                      Restore
                    </Button>
                    <Button variant="ghost" disabled={backup.protected} onClick={() => setDeleting(backup)}>
                      Delete
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
        <tfoot className="border-t border-line text-xs text-muted">
          <tr>
            <td colSpan={7} className="px-3 py-2">
              {data.backups.length} {data.backups.length === 1 ? 'backup' : 'backups'},{' '}
              {formatBytes(data.disk.backupsSize)} in all; {formatBytes(data.disk.free)} free on disk.
            </td>
          </tr>
        </tfoot>
      </table>

      <ConfirmDialog
        open={restoring !== undefined}
        title="Restore this backup?"
        busy={restore.isPending}
        error={errorMessage(restore.error)}
        onAccept={() => restoring && restore.mutate(restoring.name)}
        onCancel={() => {
          restore.reset();
          setRestoring(undefined);
        }}
      >
        {restoring && (
          <>
            <p>
              The database goes back to <strong>{restoring.name}</strong>, from{' '}
              {formatFull(restoring.createdAt)}. Everything changed since then is lost: messages, sources,
              rules, and settings.
            </p>
            <p>
              A backup of the database as it is now is taken first, so this can be undone. The hub then
              restarts, and you log in again.
            </p>
            {restoring.schema < data.schema && (
              <p className="text-muted">
                The backup comes from an older version; the hub updates its database when it starts.
              </p>
            )}
          </>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={deleting !== undefined}
        title="Delete this backup?"
        busy={remove.isPending}
        error={errorMessage(remove.error)}
        acceptLabel="Delete"
        onAccept={() => deleting && remove.mutate(deleting.name)}
        onCancel={() => {
          remove.reset();
          setDeleting(undefined);
        }}
      >
        {deleting && (
          <p>
            <strong>{deleting.name}</strong> is removed from the backups folder. This cannot be undone.
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}

export function BackupsSettings() {
  const backups = useBackups();
  const [restarting, setRestarting] = useState(false);

  return (
    <>
      {!backups.data && <Loading error={backups.error} />}
      {backups.data && (
        <Groups>
          <Group
            title="Backups"
            description={
              <>
                Copies of the hub's database, without login sessions. Restoring one on another machine needs
                the same APP_SECRET from <code className="text-xs">/etc/notify-hub.env</code>.
              </>
            }
          >
            {backups.error && <ErrorBox>{errorMessage(backups.error)}</ErrorBox>}
            <BackUpNow busy={backups.data.maintenance.busy} />
            <BackupTable data={backups.data} onRestored={() => setRestarting(true)} />
          </Group>
          <BackupForm data={backups.data} />
          <TransferGroup />
        </Groups>
      )}
      {restarting && (
        <RestartOverlay
          title="Restoring the backup; the hub is restarting"
          check={async () => {
            const response = await fetch('/api/backups', { credentials: 'same-origin' });
            // Sessions are not in backups, so a finished restore answers 401.
            if (response.status === 401) return true;
            if (!response.ok) return false;
            const data = (await response.json()) as BackupList;
            return data.maintenance.busy !== 'restart';
          }}
          onDone={() => window.location.assign('/settings/backups')}
        />
      )}
    </>
  );
}
