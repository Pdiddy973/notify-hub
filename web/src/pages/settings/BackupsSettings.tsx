import type {
  BackupInfo,
  BackupKind,
  BackupList,
  BackupSettings,
  CompactResult,
  RestoreStarted,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { ScheduleEditor } from '../../components/ScheduleEditor';
import {
  Badge,
  Button,
  ConfirmDialog,
  ErrorBox,
  Notice,
  RestartOverlay,
  Spinner,
  TextField,
  Toggle,
} from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { formatBytes, formatFull, formatTime } from '../../lib/format';
import { keys, useBackups } from '../../lib/queries';
import { fieldErrors, Group, Groups } from './parts';

const kindLabel: Record<BackupKind, string> = {
  scheduled: 'Scheduled',
  manual: 'Manual',
  'pre-update': 'Before update',
  'pre-restore': 'Before restore',
};

type Draft = Omit<Record<keyof BackupSettings, string>, 'scheduleEnabled' | 'compactAfterBackup'> & {
  scheduleEnabled: boolean;
  compactAfterBackup: boolean;
};

const toDraft = (settings: BackupSettings): Draft => ({
  scheduleEnabled: settings.scheduleEnabled,
  schedule: settings.schedule,
  timezone: settings.timezone ?? '',
  keepScheduled: String(settings.keepScheduled),
  keepPreUpdate: String(settings.keepPreUpdate),
  keepManual: String(settings.keepManual),
  compactAfterBackup: settings.compactAfterBackup,
  compactThresholdPercent: String(settings.compactThresholdPercent),
});

function ScheduleGroup({ data }: { data: BackupList }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => toDraft(data.settings));
  const save = useMutation({
    mutationFn: (body: BackupSettings) => api<BackupSettings>('/backups/settings', { method: 'PUT', body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.backups }),
  });
  const fields = fieldErrors(save.error);
  const set = (key: keyof Draft) => (value: string | boolean) => {
    save.reset();
    setDraft((d) => ({ ...d, [key]: value }));
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate({
      scheduleEnabled: draft.scheduleEnabled,
      schedule: draft.schedule.trim(),
      timezone: draft.timezone.trim() || null,
      keepScheduled: Number(draft.keepScheduled),
      keepPreUpdate: Number(draft.keepPreUpdate),
      keepManual: Number(draft.keepManual),
      compactAfterBackup: draft.compactAfterBackup,
      compactThresholdPercent: Number(draft.compactThresholdPercent),
    });
  };

  return (
    <Group
      title="Schedule and keep counts"
      description="Backups taken before a restore are kept until you delete them. The backup a pending update needs is never removed."
    >
      <form onSubmit={submit} className="space-y-4">
        {save.error && !Object.keys(fields).length && <ErrorBox>{save.error.message}</ErrorBox>}
        <Toggle
          label="Back up on a schedule"
          checked={draft.scheduleEnabled}
          onChange={set('scheduleEnabled')}
        />
        {draft.scheduleEnabled && (
          <ScheduleEditor
            expression={draft.schedule}
            timezone={draft.timezone}
            serverTimezone={data.serverTimezone}
            onExpression={set('schedule')}
            onTimezone={set('timezone')}
            expressionError={fields.schedule}
            timezoneError={fields.timezone}
          />
        )}
        <div className="grid gap-3 sm:grid-cols-3">
          <TextField
            label="Scheduled kept"
            type="number"
            min={1}
            value={draft.keepScheduled}
            onChange={(e) => set('keepScheduled')(e.target.value)}
            error={fields.keepScheduled}
          />
          <TextField
            label="Before update kept"
            type="number"
            min={1}
            value={draft.keepPreUpdate}
            onChange={(e) => set('keepPreUpdate')(e.target.value)}
            error={fields.keepPreUpdate}
          />
          <TextField
            label="Manual kept"
            type="number"
            min={0}
            value={draft.keepManual}
            onChange={(e) => set('keepManual')(e.target.value)}
            error={fields.keepManual}
            hint="0 keeps them until you delete them."
          />
        </div>
        <Toggle
          label="Compact the database after a scheduled backup"
          checked={draft.compactAfterBackup}
          onChange={set('compactAfterBackup')}
          hint="Only when free space is at least the share below and at least 10 MB."
        />
        {draft.compactAfterBackup && (
          <TextField
            label="Free space threshold (%)"
            type="number"
            min={5}
            max={90}
            value={draft.compactThresholdPercent}
            onChange={(e) => set('compactThresholdPercent')(e.target.value)}
            error={fields.compactThresholdPercent}
          />
        )}
        <div className="flex items-center gap-2">
          <Button type="submit" disabled={save.isPending}>
            Save
          </Button>
          {save.isSuccess && <span className="text-xs text-ok">Saved</span>}
        </div>
      </form>
    </Group>
  );
}

function DatabaseGroup({ data }: { data: BackupList }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const compact = useMutation({
    mutationFn: () => api<CompactResult>('/backups/compact', { method: 'POST' }),
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: keys.backups });
    },
  });
  const { database } = data;
  const share = database.size > 0 ? Math.round((database.reclaimable / database.size) * 100) : 0;

  return (
    <Group
      title="Database"
      description="Old messages are deleted by the Message history setting, but the file keeps the freed space until it is compacted."
    >
      <dl className="grid grid-cols-[10rem_1fr] gap-y-1 text-sm">
        <dt className="text-muted">Size</dt>
        <dd>{formatBytes(database.size)}</dd>
        <dt className="text-muted">Reclaimable</dt>
        <dd>
          {formatBytes(database.reclaimable)} ({share}%)
        </dd>
        <dt className="text-muted">Last compacted</dt>
        <dd>
          {database.lastCompaction
            ? `${formatTime(database.lastCompaction.at)}: ${formatBytes(database.lastCompaction.before)} to ${formatBytes(database.lastCompaction.after)}`
            : 'Never'}
        </dd>
        <dt className="text-muted">Free disk space</dt>
        <dd>{formatBytes(data.disk.free)}</dd>
      </dl>
      {compact.isSuccess && (
        <p className="text-sm text-ok">
          Compacted from {formatBytes(compact.data.before)} to {formatBytes(compact.data.after)}.
        </p>
      )}
      <Button
        variant="secondary"
        onClick={() => setConfirming(true)}
        disabled={Boolean(data.maintenance.busy)}
      >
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
    </Group>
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
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <div className="min-w-48 flex-1">
          <TextField
            label="Note (optional)"
            value={note}
            maxLength={200}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Before changing the routing rules"
          />
        </div>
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

function ExportGroup() {
  return (
    <Group
      title="Export and import"
      description="Not active yet: export and import come in Phase 7. Exports will leave secrets out."
    >
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled>
          Export settings
        </Button>
        <Button variant="secondary" disabled>
          Import settings
        </Button>
      </div>
    </Group>
  );
}

export function BackupsSettings() {
  const backups = useBackups();
  const [restarting, setRestarting] = useState(false);

  return (
    <>
      {(backups.isPending || backups.error) && (
        <div className="p-4 sm:p-6">
          {backups.error ? <ErrorBox>{errorMessage(backups.error)}</ErrorBox> : <Spinner />}
        </div>
      )}
      {backups.data && (
        <Groups>
          <Group
            title="Backups"
            wide
            description={
              <p>
                Backups are copies of the hub's database in the data folder's backups folder. Secrets in them
                stay encrypted with this hub's APP_SECRET, so restoring one on another machine needs the same{' '}
                <code>/etc/notify-hub.env</code>. Login sessions are left out.
              </p>
            }
          >
            <BackUpNow busy={backups.data.maintenance.busy} />
            <BackupTable data={backups.data} onRestored={() => setRestarting(true)} />
          </Group>
          <ScheduleGroup data={backups.data} />
          <DatabaseGroup data={backups.data} />
          <ExportGroup />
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
