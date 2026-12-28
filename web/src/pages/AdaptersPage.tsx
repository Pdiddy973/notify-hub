import type { AdapterInfo, AdapterStatus, SampleRun } from '@notify-hub/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useParams } from 'react-router';
import { EmbedPreview } from '../components/EmbedPreview';
import { SideNavLayout } from '../components/SideNav';
import { Badge, Button, ConfirmButton, ErrorBox, PageHeader, Spinner } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { formatTime } from '../lib/format';
import { keys, useAdapters } from '../lib/queries';

const statusBadges: Record<AdapterStatus, { label: string; tone: 'ok' | 'warn' | 'bad' }> = {
  ok: { label: 'Loaded', tone: 'ok' },
  'samples-failing': { label: 'Samples failing', tone: 'warn' },
  error: { label: 'Error', tone: 'bad' },
};

function Problem({ children }: { children: string }) {
  return <pre className="overflow-x-auto text-xs leading-relaxed whitespace-pre-wrap">{children}</pre>;
}

function SampleResults({ runs }: { runs: SampleRun[] }) {
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      {runs.map((run) => (
        <div key={run.name} className="min-w-0 space-y-2">
          <div className="text-xs text-muted">Sample "{run.name}"</div>
          {run.error ? (
            <ErrorBox>
              <Problem>{run.error}</Problem>
            </ErrorBox>
          ) : run.embeds?.length ? (
            run.embeds.map((embed, index) => <EmbedPreview key={index} embed={embed} />)
          ) : (
            <p className="text-sm text-muted">Ignored: the adapter returned no messages for this sample.</p>
          )}
        </div>
      ))}
    </div>
  );
}

function Permissions({ adapter }: { adapter: AdapterInfo }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (approved: string[]) =>
      api<AdapterInfo>(`/adapters/${encodeURIComponent(adapter.id)}/permissions`, {
        method: 'PUT',
        body: { approved },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.adapters }),
  });
  const { requested, approved } = adapter.permissions;
  const granted = requested.filter((permission) => approved.includes(permission));
  // The server fills shared apps only while every approved fetch goes to a Radarr or Sonarr address.
  const sharedBlockedBy = granted.some((permission) => permission.startsWith('shared:'))
    ? granted.filter(
        (permission) =>
          /^fetch:/i.test(permission) &&
          !['{radarrUrl}', '{sonarrUrl}'].includes(permission.slice('fetch:'.length)),
      )
    : [];
  return (
    <div className="space-y-2">
      <div className="text-xs font-semibold tracking-wide text-muted uppercase">Network access</div>
      {requested.map((permission) => {
        const shared = /^shared:(.+)$/.exec(permission)?.[1];
        const target = permission.slice('fetch:'.length);
        const option = shared ? undefined : /^\{(.+)\}$/.exec(target)?.[1];
        const host = shared
          ? `the ${shared} address and key under Settings, Connected apps`
          : option
            ? `the address in ${option}`
            : target;
        const isApproved = approved.includes(permission);
        return (
          <div key={permission} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="min-w-0 break-all">
              {shared ? (
                <>
                  use the <code className="text-white">{shared}</code> address and key under Settings,
                  Connected apps, for sources that leave their own empty
                </>
              ) : (
                <>
                  fetch from{' '}
                  {option ? (
                    <>
                      the address in the source option <code className="text-white">{option}</code>
                    </>
                  ) : (
                    <code className="text-white">{host}</code>
                  )}
                </>
              )}
            </span>
            <Badge tone={isApproved ? 'ok' : 'warn'}>{isApproved ? 'Approved' : 'Not approved'}</Badge>
            {isApproved ? (
              <Button
                variant="ghost"
                className="px-2 py-1 text-xs"
                disabled={save.isPending}
                onClick={() => save.mutate(approved.filter((item) => item !== permission))}
              >
                Revoke
              </Button>
            ) : (
              <ConfirmButton
                variant="secondary"
                confirmLabel={shared ? `Allow use of ${host}?` : `Allow requests to ${host}?`}
                disabled={save.isPending}
                onConfirm={() => save.mutate([...approved, permission])}
              >
                Approve
              </ConfirmButton>
            )}
          </div>
        );
      })}
      {sharedBlockedBy.length > 0 && (
        <p className="text-xs text-warn">
          The Connected apps address and key are not used while {sharedBlockedBy.join(', ')} is approved, so a
          shared key never reaches another host. Revoke it to use them.
        </p>
      )}
      {save.error && <p className="text-xs text-bad">{errorMessage(save.error)}</p>}
      <p className="text-xs text-muted">
        Without approval the adapter runs without fetch. Approve only hosts you expect this adapter to call.
      </p>
    </div>
  );
}

// Runs the samples when the adapter is opened, and again when its file was loaded again or
// its network access changed.
function Samples({ adapter }: { adapter: AdapterInfo }) {
  const run = useQuery({
    queryKey: keys.adapterSamples(adapter.id, adapter.loadedAt, adapter.permissions.approved),
    queryFn: () =>
      api<SampleRun[]>(`/adapters/${encodeURIComponent(adapter.id)}/run-samples`, { method: 'POST' }),
    staleTime: Infinity,
    retry: false,
  });
  return (
    <section className="space-y-3 border-t border-line p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold text-white">Samples</h3>
          <p className="text-xs text-muted">
            What the adapter makes of its example payloads, in its standard look. Nothing is posted.
          </p>
        </div>
        <Button
          variant="secondary"
          className="px-3 py-1.5"
          onClick={() => void run.refetch()}
          disabled={run.isFetching}
        >
          {run.isFetching ? 'Running…' : 'Run again'}
        </Button>
      </div>
      {run.isPending && <Spinner />}
      {run.error && <ErrorBox>{errorMessage(run.error)}</ErrorBox>}
      {run.data && !run.error && <SampleResults runs={run.data} />}
    </section>
  );
}

function AdapterDetail({ adapter }: { adapter: AdapterInfo }) {
  const badge = statusBadges[adapter.status];
  return (
    <>
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-semibold text-white">{adapter.name}</h2>
            <p className="text-xs break-all text-muted">
              {adapter.id} · {adapter.file}
              {adapter.version !== undefined && ` · version ${adapter.version}`} · loaded{' '}
              {formatTime(adapter.loadedAt)}
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Badge>{adapter.origin === 'built-in' ? 'Built-in' : 'File'}</Badge>
            {!adapter.active && <Badge tone="warn">Overridden by a file</Badge>}
            <Badge tone={badge.tone}>{badge.label}</Badge>
          </div>
        </div>
        {adapter.error && (
          <ErrorBox>
            {adapter.status === 'error' && (
              <div className="mb-1 font-semibold">
                The file has a problem; the last working version keeps running.
              </div>
            )}
            <Problem>{adapter.error}</Problem>
          </ErrorBox>
        )}
      </div>
      {adapter.permissions.requested.length > 0 && (
        <section className="border-t border-line p-4">
          <Permissions adapter={adapter} />
        </section>
      )}
      {adapter.active ? (
        <Samples adapter={adapter} />
      ) : (
        <p className="border-t border-line p-4 text-sm text-muted">
          Your own file with the same id is used in place of this adapter, so its samples are not run.
        </p>
      )}
    </>
  );
}

// A file and the built-in adapter it overrides share an id, so the unused one gets a longer name.
const pathName = ({ id, active }: AdapterInfo) => (active ? id : `${id}~unused`);

function NavLabel({ adapter }: { adapter: AdapterInfo }) {
  return (
    <span className="flex items-center justify-between gap-2">
      <span className="truncate">
        {adapter.name}
        {!adapter.active && ' (unused)'}
      </span>
      {adapter.status !== 'ok' && (
        <span
          role="img"
          aria-label={statusBadges[adapter.status].label}
          title={statusBadges[adapter.status].label}
          className={`size-2 shrink-0 rounded-full ${adapter.status === 'error' ? 'bg-bad' : 'bg-warn'}`}
        />
      )}
    </span>
  );
}

export function AdaptersPage() {
  const { name } = useParams();
  const adapters = useAdapters({ live: true });
  const list = adapters.data?.adapters ?? [];
  const chosen = list.find((adapter) => pathName(adapter) === name);
  if (list[0] && !chosen) return <Navigate to={`/adapters/${pathName(list[0])}`} replace />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Adapters" />
      {adapters.isPending && <Spinner />}
      {adapters.isError && <ErrorBox>{errorMessage(adapters.error)}</ErrorBox>}
      {adapters.data?.failed.map((file) => (
        <ErrorBox key={file.file}>
          <div className="mb-1 font-semibold">{file.file} could not load</div>
          <Problem>{file.error}</Problem>
        </ErrorBox>
      ))}
      {chosen && (
        <SideNavLayout
          label="Adapters"
          items={list.map((adapter) => ({
            to: `/adapters/${pathName(adapter)}`,
            label: <NavLabel adapter={adapter} />,
          }))}
        >
          <AdapterDetail key={pathName(chosen)} adapter={chosen} />
        </SideNavLayout>
      )}
      {adapters.data && (
        <p className="text-xs text-muted">
          {adapters.data.folder ? (
            <>
              Your adapter files live in <code className="break-all text-ink">{adapters.data.folder}</code>.
              Copy <code className="text-ink">_template.js</code> there to start one; saved changes load
              within a second, and a broken change never replaces the version that works.
            </>
          ) : (
            'Only the built-in adapters are loaded.'
          )}
        </p>
      )}
    </div>
  );
}
