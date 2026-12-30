import type {
  ApplyStarted,
  HistoryEntry,
  ReleaseInfo,
  UpdateProgress,
  UpdateSettings,
  UpdateStatus,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Badge,
  Button,
  ChannelOptions,
  ConfirmDialog,
  ErrorBox,
  Notice,
  RestartOverlay,
  TextField,
  Toggle,
} from '../../components/ui';
import { api, errorMessage } from '../../lib/api';
import { formatFull, formatTime } from '../../lib/format';
import { keys, useChannels, useUpdates } from '../../lib/queries';
import { useStreamEvent, useStreamResume } from '../../lib/stream';
import {
  Group,
  Groups,
  Loading,
  SelectRow,
  SettingsForm,
  TextRow,
  ToggleRow,
  useSettingsForm,
} from './parts';
import { ScheduleRows } from './ScheduleRows';

const stepLabel: Record<UpdateProgress['step'], string> = {
  download: 'Downloading',
  verify: 'Checking the checksum',
  extract: 'Unpacking',
  backup: 'Backing up the database',
  switch: 'Switching to the new release',
  restart: 'Restarting',
};

// Update progress from the live stream.
function useUpdateProgress(): UpdateProgress | undefined {
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<UpdateProgress>();
  const clear = () => {
    setProgress(undefined);
    void queryClient.invalidateQueries({ queryKey: keys.updates });
  };
  useStreamEvent<UpdateProgress | null>('updates.progress', (next) => (next ? setProgress(next) : clear()));
  // The end of the update can be among the events missed while the stream was closed.
  useStreamResume(clear);
  return progress;
}

function ReleaseBadges({ release }: { release: ReleaseInfo }) {
  return (
    <span className="flex flex-wrap gap-1">
      {release.prerelease && <Badge tone="warn">Pre-release</Badge>}
      {release.major && <Badge tone="warn">New major version</Badge>}
      {release.databaseChanges && <Badge tone="warn">Includes database changes</Badge>}
      {release.manifest && !release.eligible && release.reason?.startsWith('Built for Node') && (
        <Badge tone="bad">Needs Node {release.manifest.node}</Badge>
      )}
    </span>
  );
}

// Who restarts and what to look for once the hub is back.
interface Restart {
  from: string;
  to: string;
  title: string;
}

function UpdateDialog({
  release,
  running,
  open,
  onClose,
  onStarted,
}: {
  release: ReleaseInfo;
  running: string;
  open: boolean;
  onClose: () => void;
  onStarted: (restart: Restart) => void;
}) {
  const [backup, setBackup] = useState(true);
  const [override, setOverride] = useState('');
  const apply = useMutation({
    mutationFn: () =>
      api<ApplyStarted>('/updates/apply', {
        method: 'POST',
        body: { version: release.version, backup, ...(override.trim() ? { override: override.trim() } : {}) },
      }),
    onSuccess: () =>
      onStarted({ from: running, to: release.version, title: `Updating to ${release.version}` }),
  });
  const blocked = release.databaseChanges && !backup && override.trim() !== release.version;

  return (
    <ConfirmDialog
      open={open}
      title={`Update to ${release.version}?`}
      acceptLabel="Update now"
      acceptDisabled={blocked}
      busy={apply.isPending}
      error={errorMessage(apply.error)}
      onAccept={() => apply.mutate()}
      onCancel={() => {
        apply.reset();
        onClose();
      }}
    >
      <p>
        The hub moves from {running} to {release.version} and restarts. Webhooks sent during the restart are
        refused for a few seconds; messages already received stay queued.
      </p>
      <Toggle label="Back up the database first" checked={backup} onChange={setBackup} />
      {backup ? (
        <p className="text-muted">
          If the new version does not start, the hub goes back to {running} and restores this backup.
        </p>
      ) : release.databaseChanges ? (
        <>
          <Notice>
            This release changes the database. Without a backup, a rollback could not restore it, and{' '}
            {running} may not be able to read the changed database.
          </Notice>
          <TextField
            label={`Type ${release.version} to update without a backup`}
            value={override}
            onChange={(e) => setOverride(e.target.value)}
            spellCheck={false}
          />
        </>
      ) : (
        <p className="text-muted">Without a backup, a rollback switches the code back only.</p>
      )}
    </ConfirmDialog>
  );
}

function ReleaseGroup({
  status,
  onRestart,
}: {
  status: UpdateStatus;
  onRestart: (restart: Restart) => void;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const skip = useMutation({
    mutationFn: (version: string) =>
      api<UpdateStatus>('/updates/skip', { method: 'POST', body: { version } }),
    onSuccess: (data) => queryClient.setQueryData(keys.updates, data),
  });
  const release = status.available ?? status.latest;
  if (!release) return null;
  const shownIsLatest = release.version === status.latest?.version;

  return (
    <Group
      title={`Version ${release.version}`}
      actions={
        <a
          href={release.url.startsWith('https://') ? release.url : undefined}
          target="_blank"
          rel="noreferrer"
          className="rounded px-3 py-1.5 text-sm text-muted hover:bg-raised hover:text-ink"
        >
          On GitHub
        </a>
      }
    >
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
        {release.publishedAt && (
          <span title={formatFull(release.publishedAt)}>Published {formatTime(release.publishedAt)}</span>
        )}
        <ReleaseBadges release={release} />
      </div>
      {!shownIsLatest && status.latest && (
        <Notice>
          {status.latest.version} is newer but cannot be applied: {status.latest.reason}
        </Notice>
      )}
      {!release.eligible && <Notice>This release cannot be applied: {release.reason}</Notice>}
      {status.applyBlocked && release.eligible && (
        <Notice>Update now is not available: {status.applyBlocked}</Notice>
      )}
      <pre className="max-h-80 overflow-auto rounded border border-line bg-page p-3 text-xs whitespace-pre-wrap text-ink">
        {release.notes || 'No release notes.'}
      </pre>
      {skip.error && <ErrorBox>{errorMessage(skip.error)}</ErrorBox>}
      <div className="flex flex-wrap gap-2">
        <Button
          onClick={() => setConfirming(true)}
          disabled={!release.eligible || Boolean(status.applyBlocked)}
        >
          Update now
        </Button>
        <Button variant="secondary" onClick={() => skip.mutate(release.version)} disabled={skip.isPending}>
          Skip this version
        </Button>
      </div>
      {release.eligible && (
        <UpdateDialog
          key={release.version}
          release={release}
          running={status.running}
          open={confirming}
          onClose={() => setConfirming(false)}
          onStarted={(restart) => {
            setConfirming(false);
            onRestart(restart);
          }}
        />
      )}
    </Group>
  );
}

function RollbackGroup({
  status,
  onRestart,
}: {
  status: UpdateStatus;
  onRestart: (restart: Restart) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const target = status.rollbackTo;
  const rollback = useMutation({
    mutationFn: () => api<ApplyStarted>('/updates/rollback', { method: 'POST' }),
    onSuccess: () => {
      setConfirming(false);
      if (target)
        onRestart({ from: status.running, to: target.version, title: `Rolling back to ${target.version}` });
    },
  });
  if (!target) return null;
  return (
    <Group title="Roll back">
      <p className="text-sm">
        Go back to {target.version}, the version that ran before this one, and restore the backup taken before
        the update.
      </p>
      <Button variant="secondary" onClick={() => setConfirming(true)} disabled={Boolean(status.applyBlocked)}>
        Roll back to {target.version}
      </Button>
      <ConfirmDialog
        open={confirming}
        title={`Roll back to ${target.version}?`}
        acceptLabel="Roll back"
        busy={rollback.isPending}
        error={errorMessage(rollback.error)}
        onAccept={() => rollback.mutate()}
        onCancel={() => {
          rollback.reset();
          setConfirming(false);
        }}
      >
        <p>
          The hub returns to {target.version} and the database goes back to <strong>{target.backup}</strong>,
          taken before the update. Messages, sources, rules, and settings changed since then are lost.
        </p>
        <p>A backup of the database as it is now is taken first. The hub restarts, and you log in again.</p>
      </ConfirmDialog>
    </Group>
  );
}

function AutoUpdateForm({ status }: { status: UpdateStatus }) {
  const queryClient = useQueryClient();
  const channels = useChannels({ botOnly: true }).data ?? [];
  const { settings } = status;
  const store = (next: UpdateSettings) => {
    queryClient.setQueryData<UpdateStatus>(keys.updates, (data) => data && { ...data, settings: next });
    void queryClient.invalidateQueries({ queryKey: keys.updates });
  };
  const put = (body: Partial<UpdateSettings>) =>
    api<UpdateSettings>('/updates/settings', { method: 'PUT', body });
  const form = useSettingsForm({
    saved: {
      channel: settings.channel as string,
      autoUpdate: settings.autoUpdate,
      schedule: settings.schedule,
      timezone: settings.timezone ?? '',
      backupBeforeAuto: settings.backupBeforeAuto,
      allowMajor: settings.allowMajor,
      pauseWhenBusy: settings.pauseWhenBusy,
      pinnedVersion: settings.pinnedVersion ?? '',
      notifyChannelId: settings.notifyChannelId ?? '',
    },
    submit: (values) =>
      put({
        ...values,
        channel: values.channel as UpdateSettings['channel'],
        schedule: values.schedule.trim(),
        timezone: values.timezone.trim() || null,
        pinnedVersion: values.pinnedVersion.trim() || null,
        notifyChannelId: values.notifyChannelId || null,
      }),
    onSaved: store,
  });
  const clearSkipped = useMutation({ mutationFn: () => put({ skippedVersions: [] }), onSuccess: store });
  const { values, errors, set } = form;

  return (
    <SettingsForm form={form}>
      <Group title="Automatic updates">
        <ToggleRow
          label="Update on a schedule"
          hint={
            values.autoUpdate
              ? undefined
              : 'Off: the hub checks every 6 hours and posts when a release is available.'
          }
          checked={values.autoUpdate}
          onChange={set('autoUpdate')}
        />
        {values.autoUpdate && (
          <>
            <ScheduleRows
              expression={values.schedule}
              timezone={values.timezone}
              serverTimezone={status.serverTimezone}
              onExpression={set('schedule')}
              onTimezone={set('timezone')}
              expressionError={errors.schedule}
              timezoneError={errors.timezone}
            />
            <ToggleRow
              label="Back up first"
              hint="Off: releases that change the database are skipped, since no one is there to approve them."
              checked={values.backupBeforeAuto}
              onChange={set('backupBeforeAuto')}
            />
            <ToggleRow
              label="Allow new major versions"
              checked={values.allowMajor}
              onChange={set('allowMajor')}
            />
            <ToggleRow
              label="Wait for an empty queue"
              hint="Waits up to 10 minutes, then tries again at the next scheduled time."
              checked={values.pauseWhenBusy}
              onChange={set('pauseWhenBusy')}
            />
          </>
        )}
      </Group>
      <Group title="Releases">
        <SelectRow label="Release channel" value={values.channel} onChange={set('channel')}>
          <option value="stable">Stable releases only</option>
          <option value="prerelease">Include pre-releases</option>
        </SelectRow>
        <TextRow
          label="Stay on version"
          hint="Newer releases are ignored while this is set."
          value={values.pinnedVersion}
          onChange={set('pinnedVersion')}
          placeholder="Not set"
          error={errors.pinnedVersion}
        />
        <SelectRow
          label="Post update news to"
          hint="Unless Routing, Notify Hub (alerts), sends them elsewhere."
          value={values.notifyChannelId}
          onChange={set('notifyChannelId')}
          error={errors.notifyChannelId}
        >
          <ChannelOptions value={values.notifyChannelId} channels={channels} emptyLabel="The alert channel" />
        </SelectRow>
        {settings.skippedVersions.length > 0 && (
          <p className="text-xs text-muted">
            Skipped: {settings.skippedVersions.join(', ')}.{' '}
            <button
              type="button"
              className="underline hover:text-ink"
              onClick={() => clearSkipped.mutate()}
              disabled={clearSkipped.isPending}
            >
              Clear
            </button>
          </p>
        )}
        {clearSkipped.error && <ErrorBox>{errorMessage(clearSkipped.error)}</ErrorBox>}
      </Group>
    </SettingsForm>
  );
}

const statusTone: Record<HistoryEntry['status'], 'muted' | 'ok' | 'warn' | 'bad'> = {
  running: 'warn',
  ok: 'ok',
  failed: 'bad',
  'rolled-back': 'bad',
  skipped: 'muted',
  cancelled: 'muted',
};

function HistoryTable({ history }: { history: HistoryEntry[] }) {
  if (history.length === 0) return <p className="text-sm text-muted">Nothing yet.</p>;
  return (
    <div className="overflow-x-auto rounded border border-line">
      <table className="w-full text-sm">
        <thead className="border-b border-line text-left text-xs tracking-wide text-muted uppercase">
          <tr>
            <th className="px-3 py-2 font-semibold">When</th>
            <th className="px-3 py-2 font-semibold">What</th>
            <th className="px-3 py-2 font-semibold">Trigger</th>
            <th className="px-3 py-2 font-semibold">From</th>
            <th className="px-3 py-2 font-semibold">To</th>
            <th className="px-3 py-2 font-semibold">Result</th>
            <th className="px-3 py-2 font-semibold">Details</th>
          </tr>
        </thead>
        <tbody>
          {history.map((entry) => (
            <tr key={entry.id} className="border-b border-line/50 last:border-0">
              <td className="px-3 py-2 whitespace-nowrap" title={formatFull(entry.startedAt)}>
                {formatTime(entry.startedAt)}
              </td>
              <td className="px-3 py-2">{entry.action}</td>
              <td className="px-3 py-2 text-muted">{entry.trigger ?? ''}</td>
              <td className="px-3 py-2">{entry.fromVersion ?? ''}</td>
              <td className="px-3 py-2">{entry.toVersion ?? ''}</td>
              <td className="px-3 py-2">
                <Badge tone={statusTone[entry.status]}>{entry.status}</Badge>
              </td>
              <td className="max-w-md px-3 py-2 text-muted">
                {entry.error ?? entry.result ?? ''}
                {entry.backup && <span className="block text-xs">Backup: {entry.backup}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Shows a failed or rolled-back update until a newer entry replaces it.
function ResultBanner({ status }: { status: UpdateStatus }) {
  const last = status.lastResult;
  if (!last || !['failed', 'rolled-back'].includes(last.status)) return null;
  return (
    <ErrorBox>
      <strong>
        {last.action === 'rollback' ? 'Roll back' : 'Update'}{' '}
        {last.status === 'rolled-back' ? 'rolled back' : 'failed'}:
      </strong>{' '}
      {last.error ?? last.result}
    </ErrorBox>
  );
}

export function UpdatesSettings() {
  const queryClient = useQueryClient();
  const progress = useUpdateProgress();
  const [restart, setRestart] = useState<Restart>();
  const updates = useUpdates({ fast: Boolean(progress && progress.step !== 'restart') });
  const check = useMutation({
    mutationFn: () => api<UpdateStatus>('/updates/check', { method: 'POST' }),
    onSuccess: (data) => queryClient.setQueryData(keys.updates, data),
  });
  const status = updates.data;
  const shownProgress = progress ?? status?.progress;

  return (
    <>
      {!status && <Loading error={updates.error} />}
      {status && (
        <Groups>
          <Group
            title={`Notify Hub ${status.running}`}
            description={
              <>
                {status.lastCheckedAt
                  ? `${status.available || status.latest ? '' : 'Up to date. '}Last checked ${formatTime(status.lastCheckedAt)}.`
                  : 'Not checked for updates yet.'}{' '}
                Node {status.node}.
                {status.lastScheduledRun &&
                  ` Last scheduled run ${formatTime(status.lastScheduledRun.at)}: ${status.lastScheduledRun.outcome}.`}
              </>
            }
            actions={
              <Button variant="secondary" onClick={() => check.mutate()} disabled={check.isPending}>
                {check.isPending ? 'Checking…' : 'Check now'}
              </Button>
            }
          >
            <ResultBanner status={status} />
            {updates.error && <ErrorBox>{errorMessage(updates.error)}</ErrorBox>}
            {check.error && <ErrorBox>{errorMessage(check.error)}</ErrorBox>}
            {status.pending && (
              <p className="text-sm">
                Update from {status.pending.from} to {status.pending.to} is being confirmed.
              </p>
            )}
            {status.checkError && (
              <div className="mt-3">
                <Notice>The last check failed: {status.checkError}</Notice>
              </div>
            )}
            {shownProgress && (
              <p className="mt-3 text-sm text-ink" role="status">
                {stepLabel[shownProgress.step]} {shownProgress.version}
                {shownProgress.percent !== undefined && shownProgress.step === 'download'
                  ? ` (${shownProgress.percent}%)`
                  : ''}
              </p>
            )}
          </Group>
          <ReleaseGroup status={status} onRestart={setRestart} />
          <RollbackGroup status={status} onRestart={setRestart} />
          <AutoUpdateForm status={status} />
          <Group title="History">
            <HistoryTable history={status.history} />
          </Group>
        </Groups>
      )}
      {restart && (
        <RestartOverlay
          title={restart.title}
          check={async () => {
            const response = await fetch('/api/updates', { credentials: 'same-origin' });
            // A restored backup has no sessions, so the hub is back but wants a new login.
            if (response.status === 401) return true;
            if (!response.ok) return false;
            const data = (await response.json()) as UpdateStatus;
            if (data.running === restart.to && !data.pending) return true;
            return (
              data.running === restart.from &&
              !data.pending &&
              Boolean(data.lastResult && ['rolled-back', 'failed'].includes(data.lastResult.status))
            );
          }}
          onDone={() => window.location.assign('/settings/updates')}
        />
      )}
    </>
  );
}
