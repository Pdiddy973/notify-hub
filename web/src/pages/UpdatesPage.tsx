import type {
  ApplyStarted,
  HistoryEntry,
  ReleaseInfo,
  UpdateProgress,
  UpdateSettings,
  UpdateStatus,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ScheduleEditor } from '../components/ScheduleEditor';
import {
  Badge,
  Button,
  Card,
  ChannelSelect,
  ConfirmDialog,
  ErrorBox,
  Notice,
  PageHeader,
  RestartOverlay,
  SelectField,
  Spinner,
  TextField,
  Toggle,
} from '../components/ui';
import { api, ApiRequestError, errorMessage } from '../lib/api';
import { formatFull, formatTime } from '../lib/format';
import { keys, useChannels, useUpdates } from '../lib/queries';

function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold text-white">{title}</h2>
        {actions && <div className="ml-auto flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </Card>
  );
}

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
  const [progress, setProgress] = useState<UpdateProgress>();
  useEffect(() => {
    const source = new EventSource('/api/stream');
    source.addEventListener('updates.progress', (event) => {
      setProgress(JSON.parse((event as MessageEvent<string>).data) as UpdateProgress);
    });
    return () => source.close();
  }, []);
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

function ReleaseCard({ status, onRestart }: { status: UpdateStatus; onRestart: (restart: Restart) => void }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const skip = useMutation({
    mutationFn: (version: string) =>
      api<UpdateStatus>('/updates/skip', { method: 'POST', body: { version } }),
    onSuccess: (data) => queryClient.setQueryData(keys.updates, data),
  });
  const release = status.available ?? status.latest;
  if (!release) {
    return (
      <Section title="Latest release">
        <p className="text-sm text-muted">
          {status.lastCheckedAt ? `${status.running} is the newest version.` : 'Not checked yet.'}
        </p>
      </Section>
    );
  }
  const shownIsLatest = release.version === status.latest?.version;

  return (
    <Section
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
    </Section>
  );
}

function RollbackCard({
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
    <Section title="Roll back">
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
    </Section>
  );
}

type Draft = Omit<UpdateSettings, 'timezone' | 'pinnedVersion' | 'notifyChannelId'> & {
  timezone: string;
  pinnedVersion: string;
  notifyChannelId: string;
};

function AutoUpdateCard({ status }: { status: UpdateStatus }) {
  const queryClient = useQueryClient();
  const channels = useChannels();
  const [draft, setDraft] = useState<Draft>(() => ({
    ...status.settings,
    timezone: status.settings.timezone ?? '',
    pinnedVersion: status.settings.pinnedVersion ?? '',
    notifyChannelId: status.settings.notifyChannelId ?? '',
  }));
  const save = useMutation({
    mutationFn: (body: Partial<UpdateSettings>) =>
      api<UpdateSettings>('/updates/settings', { method: 'PUT', body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.updates }),
  });
  const fields = save.error instanceof ApiRequestError ? save.error.fieldErrors() : {};
  const set =
    <K extends keyof Draft>(key: K) =>
    (value: Draft[K]) => {
      save.reset();
      setDraft((d) => ({ ...d, [key]: value }));
    };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate({
      channel: draft.channel,
      autoUpdate: draft.autoUpdate,
      schedule: draft.schedule.trim(),
      timezone: draft.timezone.trim() || null,
      backupBeforeAuto: draft.backupBeforeAuto,
      allowMajor: draft.allowMajor,
      pauseWhenBusy: draft.pauseWhenBusy,
      pinnedVersion: draft.pinnedVersion.trim() || null,
      notifyChannelId: draft.notifyChannelId || null,
    });
  };

  return (
    <Section title="Automatic updates">
      <form onSubmit={submit} className="space-y-4">
        {save.error && !Object.keys(fields).length && <ErrorBox>{save.error.message}</ErrorBox>}
        <SelectField
          label="Releases"
          value={draft.channel}
          onChange={(e) => set('channel')(e.target.value as Draft['channel'])}
        >
          <option value="stable">Stable releases only</option>
          <option value="prerelease">Include pre-releases</option>
        </SelectField>
        <Toggle
          label="Update automatically on a schedule"
          checked={draft.autoUpdate}
          onChange={set('autoUpdate')}
          hint="Off: the hub checks every 6 hours and posts when a release is available."
        />
        {draft.autoUpdate && (
          <>
            <ScheduleEditor
              expression={draft.schedule}
              timezone={draft.timezone}
              serverTimezone={status.serverTimezone}
              onExpression={set('schedule')}
              onTimezone={set('timezone')}
              expressionError={fields.schedule}
              timezoneError={fields.timezone}
            />
            <Toggle
              label="Back up before an automatic update"
              checked={draft.backupBeforeAuto}
              onChange={set('backupBeforeAuto')}
              hint="Off: releases that change the database are skipped, since no one is there to approve them."
            />
            <Toggle
              label="Allow new major versions"
              checked={draft.allowMajor}
              onChange={set('allowMajor')}
            />
            <Toggle
              label="Wait for an empty queue"
              checked={draft.pauseWhenBusy}
              onChange={set('pauseWhenBusy')}
              hint="Waits up to 10 minutes, then tries again at the next scheduled time."
            />
          </>
        )}
        <TextField
          label="Stay on version (optional)"
          value={draft.pinnedVersion}
          onChange={(e) => set('pinnedVersion')(e.target.value)}
          placeholder="1.2.0"
          spellCheck={false}
          error={fields.pinnedVersion}
          hint="Newer releases are ignored while this is set."
        />
        <ChannelSelect
          label="Post update news to"
          value={draft.notifyChannelId}
          onChange={set('notifyChannelId')}
          channels={channels.data ?? []}
          emptyLabel="The alert channel"
        />
        {status.settings.skippedVersions.length > 0 && (
          <p className="text-xs text-muted">
            Skipped: {status.settings.skippedVersions.join(', ')}.{' '}
            <button
              type="button"
              className="underline hover:text-ink"
              onClick={() => save.mutate({ skippedVersions: [] })}
            >
              Clear
            </button>
          </p>
        )}
        <p className="text-xs text-muted">How many backups are kept is set on the Backups page.</p>
        <div className="flex items-center gap-2">
          <Button type="submit" disabled={save.isPending}>
            Save
          </Button>
          {save.isSuccess && <span className="text-xs text-ok">Saved</span>}
        </div>
      </form>
    </Section>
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
  return (
    <Card className="overflow-x-auto">
      <h2 className="px-4 pt-4 font-semibold text-white">History</h2>
      <table className="mt-2 w-full text-sm">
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
          {history.length === 0 && (
            <tr>
              <td colSpan={7} className="px-3 py-6 text-center text-muted">
                Nothing yet.
              </td>
            </tr>
          )}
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
    </Card>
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

export function UpdatesPage() {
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
    <div className="space-y-4">
      <PageHeader title="Updates">
        <Button variant="secondary" onClick={() => check.mutate()} disabled={check.isPending}>
          {check.isPending ? 'Checking…' : 'Check now'}
        </Button>
      </PageHeader>
      {updates.isPending && <Spinner />}
      {updates.error && <ErrorBox>{errorMessage(updates.error)}</ErrorBox>}
      {check.error && <ErrorBox>{errorMessage(check.error)}</ErrorBox>}
      {status && (
        <>
          <ResultBanner status={status} />
          <Card className="p-4">
            <dl className="grid grid-cols-[10rem_1fr] gap-y-1 text-sm">
              <dt className="text-muted">Running</dt>
              <dd>
                {status.running} <span className="text-muted">(Node {status.node})</span>
              </dd>
              <dt className="text-muted">Last checked</dt>
              <dd>{status.lastCheckedAt ? formatTime(status.lastCheckedAt) : 'Never'}</dd>
              {status.lastScheduledRun && (
                <>
                  <dt className="text-muted">Last scheduled run</dt>
                  <dd>
                    {formatTime(status.lastScheduledRun.at)}: {status.lastScheduledRun.outcome}
                  </dd>
                </>
              )}
              {status.pending && (
                <>
                  <dt className="text-muted">Pending</dt>
                  <dd>
                    {status.pending.from} to {status.pending.to}, being confirmed
                  </dd>
                </>
              )}
            </dl>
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
          </Card>
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="space-y-4">
              <ReleaseCard status={status} onRestart={setRestart} />
              <RollbackCard status={status} onRestart={setRestart} />
            </div>
            <AutoUpdateCard status={status} />
          </div>
          <HistoryTable history={status.history} />
        </>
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
          onDone={() => window.location.assign('/updates')}
        />
      )}
    </div>
  );
}
