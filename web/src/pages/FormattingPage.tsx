import {
  renderEmbed,
  severities,
  severityColors,
  withEventSeverity,
  type EmbedLayout,
  type FieldLayout,
  type MessageField,
  type SourceStyle,
  type SourceStyleInfo,
} from '@notify-hub/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useBlocker, useSearchParams } from 'react-router';
import { ColorField } from '../components/ColorField';
import { EmbedPreview } from '../components/EmbedPreview';
import {
  Button,
  Card,
  ConfirmButton,
  ConfirmDialog,
  ErrorBox,
  fieldClass,
  Notice,
  PageHeader,
  SelectField,
  Spinner,
  TextField,
  Toggle,
} from '../components/ui';
import { api, ApiRequestError, errorMessage } from '../lib/api';
import { colorHex } from '../lib/format';
import {
  cleanStyle,
  fieldRows,
  knownEvents,
  knownFields,
  layoutForEvent,
  moveItem,
  sameStyle,
} from '../lib/layout';
import { keys, useSources, useSourceStyle } from '../lib/queries';

// Offered beside the picker, with the names screen readers use.
const swatches: [string, string][] = [
  ['#5865f2', 'Blurple'],
  ['#3498db', 'Blue'],
  ['#1abc9c', 'Teal'],
  ['#2ecc71', 'Green'],
  ['#f1c40f', 'Yellow'],
  ['#e67e22', 'Orange'],
  ['#e74c3c', 'Red'],
  ['#e91e63', 'Pink'],
  ['#9b59b6', 'Purple'],
  ['#95a5a6', 'Grey'],
];

function Section({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-3 border-t border-line p-4 first:border-t-0">
      <div>
        <h2 className="font-semibold text-white">{title}</h2>
        {hint && <p className="text-xs text-muted">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

// The fields in the order they are shown. Rows are dragged by their handle or moved with the arrows.
function FieldList({
  rows,
  known,
  onChange,
}: {
  rows: FieldLayout[];
  known: MessageField[];
  onChange: (rows: FieldLayout[]) => void;
}) {
  const [dragged, setDragged] = useState<number>();
  const change = (index: number, changes: Partial<FieldLayout>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...changes } : row)));
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted">No fields seen yet. They appear here once a message has some.</p>
    );
  }
  return (
    <ul className="divide-y divide-line rounded border border-line">
      {rows.map((row, index) => {
        const inline = row.inline ?? known.find(({ name }) => name === row.name)?.inline ?? false;
        return (
          <li
            key={row.name}
            onDragOver={(e) => {
              if (dragged !== undefined) e.preventDefault();
            }}
            onDrop={(e) => {
              if (dragged === undefined) return;
              e.preventDefault();
              onChange(moveItem(rows, dragged, index));
              setDragged(undefined);
            }}
            className={`flex flex-wrap items-center gap-x-3 gap-y-2 px-2 py-2 ${
              dragged === index ? 'opacity-50' : ''
            }`}
          >
            <span
              draggable
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', row.name);
                setDragged(index);
              }}
              onDragEnd={() => setDragged(undefined)}
              title="Drag to move"
              aria-hidden="true"
              className="cursor-grab px-1 text-muted select-none"
            >
              ⠿
            </span>
            <Toggle
              label={`Show ${row.name}`}
              hideLabel
              checked={row.show}
              onChange={(show) => change(index, { show })}
            />
            <span
              className={`min-w-0 flex-1 basis-24 truncate text-sm ${row.show ? 'text-white' : 'text-muted'}`}
              title={row.name}
            >
              {row.name}
            </span>
            <input
              aria-label={`Name shown for ${row.name}`}
              value={row.label ?? ''}
              placeholder={row.name}
              maxLength={256}
              disabled={!row.show}
              onChange={(e) => change(index, { label: e.target.value })}
              className={`${fieldClass} order-1 max-w-44 min-w-28 flex-1 py-1 disabled:opacity-50 sm:order-none`}
            />
            <label className="order-1 flex items-center gap-1.5 text-xs text-muted sm:order-none">
              <input
                type="checkbox"
                checked={inline}
                disabled={!row.show}
                onChange={(e) => change(index, { inline: e.target.checked })}
              />
              Side by side
            </label>
            <span className="flex">
              <Button
                variant="ghost"
                className="px-2 py-1"
                aria-label={`Move ${row.name} up`}
                disabled={index === 0}
                onClick={() => onChange(moveItem(rows, index, index - 1))}
              >
                ↑
              </Button>
              <Button
                variant="ghost"
                className="px-2 py-1"
                aria-label={`Move ${row.name} down`}
                disabled={index === rows.length - 1}
                onClick={() => onChange(moveItem(rows, index, index + 1))}
              >
                ↓
              </Button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function LayoutEditor({
  layout,
  known,
  titleError,
  onChange,
}: {
  layout: EmbedLayout;
  known: MessageField[];
  titleError?: string;
  onChange: (layout: EmbedLayout) => void;
}) {
  const set = (changes: Partial<EmbedLayout>) => onChange({ ...layout, ...changes });
  // Shown is the standard, so only a part that is off is stored.
  const part = (name: 'author' | 'link' | 'body' | 'footer' | 'timestamp', label: string) => (
    <Toggle
      label={label}
      checked={layout[name] !== false}
      onChange={(on) => set({ [name]: on ? undefined : false })}
    />
  );
  const rows = fieldRows(layout, known);
  return (
    <>
      <Section title="Color" hint="The bar along the left side of the message.">
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            label="Embed color"
            value={layout.color ? 'one' : 'severity'}
            onChange={(e) => set({ color: e.target.value === 'one' ? swatches[0]![0] : undefined })}
          >
            <option value="severity">By severity</option>
            <option value="one">One color</option>
          </SelectField>
        </div>
        {layout.color ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <ColorField label="Embed color" value={layout.color} onChange={(color) => set({ color })} />
              {swatches.map(([color, name]) => (
                <button
                  key={color}
                  type="button"
                  title={name}
                  aria-label={name}
                  aria-pressed={layout.color === color}
                  onClick={() => set({ color })}
                  style={{ backgroundColor: color }}
                  className={`size-7 cursor-pointer rounded-full border-2 ${
                    layout.color === color ? 'border-white' : 'border-transparent'
                  }`}
                />
              ))}
            </div>
            <p className="text-xs text-muted">
              Used for every severity, so errors no longer stand out by color.
            </p>
          </>
        ) : (
          <p className="text-xs text-muted">
            The color of each severity is set under Icon and severity colors, below.
          </p>
        )}
      </Section>
      <Section title="Parts" hint="Discord sets the order of these parts; the fields below can be moved.">
        <div className="grid gap-3 sm:grid-cols-2">
          {part('author', 'Source name and icon')}
          {part('link', 'Link on the title')}
          {part('body', 'Text')}
          {part('footer', 'Event name in the footer')}
          {part('timestamp', 'Time')}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            label="Image"
            value={layout.image ?? 'large'}
            onChange={(e) => {
              const image = e.target.value as NonNullable<EmbedLayout['image']>;
              set({ image: image === 'large' ? undefined : image });
            }}
          >
            <option value="large">Large, below the fields</option>
            <option value="thumbnail">Small, in the corner</option>
            <option value="off">Off</option>
          </SelectField>
          <TextField
            label="Title"
            value={layout.title ?? ''}
            placeholder="{{title}}"
            maxLength={256}
            spellCheck={false}
            onChange={(e) => set({ title: e.target.value })}
            error={titleError}
            hint="Use {{title}}, {{event}}, {{severity}}, {{source}}, or a field, such as {{Quality}}."
          />
        </div>
      </Section>
      <Section
        title="Fields"
        hint="Turn fields on or off, drag them into order, and type another name to show. A field a message does not have is skipped."
      >
        <FieldList rows={rows} known={known} onChange={(fields) => set({ fields })} />
        <Toggle
          label="Show fields that are not in this list"
          checked={layout.otherFields !== false}
          onChange={(on) => set({ fields: rows, otherFields: on ? undefined : false })}
          hint="New kinds of messages can bring new fields; they go below the others."
        />
      </Section>
    </>
  );
}

function StyleEditor({ sourceId, info }: { sourceId: string; info: SourceStyleInfo }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<SourceStyle>();
  // Empty edits the layout for every event.
  const [scope, setScope] = useState('');
  const [shown, setShown] = useState('');
  const { examples } = info;
  const style = draft ?? info.style;
  const dirty = draft !== undefined && !sameStyle(draft, info.style);

  const save = useMutation({
    mutationFn: (next: SourceStyle) =>
      api<SourceStyle>(`/sources/${encodeURIComponent(sourceId)}/style`, {
        method: 'PUT',
        body: cleanStyle(next),
      }),
    onSuccess: (saved, sent) => {
      queryClient.setQueryData<SourceStyleInfo>(keys.sourceStyle(sourceId), (now) =>
        now ? { ...now, style: saved } : now,
      );
      // Changes made while the save was running stay.
      setDraft((now) => (now === sent ? undefined : now));
    },
  });
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty &&
      (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search),
  );

  const edit = (changes: Partial<SourceStyle>) => {
    if (save.error) save.reset();
    setDraft({ ...style, ...changes });
  };
  const own = style.events && Object.hasOwn(style.events, scope) ? style.events[scope] : undefined;
  const layout = scope ? own : (style.layout ?? {});
  const setLayout = (next: EmbedLayout) =>
    edit(scope ? { events: { ...style.events, [scope]: next } } : { layout: next });
  const setSeverity = (severity: string) =>
    edit({
      severities: Object.fromEntries([
        ...Object.entries(style.severities ?? {}).filter(([event]) => event !== scope),
        ...(severity ? [[scope, severity]] : []),
      ]) as SourceStyle['severities'],
    });
  const removeOwn = () =>
    edit({
      events: Object.fromEntries(Object.entries(style.events ?? {}).filter(([event]) => event !== scope)),
    });

  // Known events, and events with a layout that were not seen lately.
  const events = [
    ...new Set([
      ...knownEvents(info).map(({ name }) => name),
      ...Object.keys(style.events ?? {}),
      ...Object.keys(style.severities ?? {}),
    ]),
  ];
  const example =
    examples.find(({ message }) => message.event === (scope || shown)) ?? (scope ? undefined : examples[0]);
  const errors = save.error instanceof ApiRequestError ? save.error.fieldErrors() : {};
  const titlePath = scope ? `events.${scope}.title` : 'layout.title';
  const inPlace = Boolean(errors.icon || errors[titlePath]);

  return (
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,34rem)]">
      <Card className="order-2 min-w-0 xl:order-1">
        <Section
          title="Layout for"
          hint="Pick an event to give it its own severity, color, and layout. An event without its own layout uses the one for every event."
        >
          <SelectField label="Event" value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="">Every event</option>
            {events.map((event) => (
              <option key={event} value={event}>
                {event}
                {[
                  style.events && Object.hasOwn(style.events, event) ? 'own layout' : '',
                  style.severities && Object.hasOwn(style.severities, event) ? style.severities[event] : '',
                ]
                  .filter(Boolean)
                  .map((note) => ` (${note})`)
                  .join('')}
              </option>
            ))}
          </SelectField>
          {scope && (
            <div className="space-y-1">
              <SelectField
                label="Severity"
                value={
                  style.severities && Object.hasOwn(style.severities, scope) ? style.severities[scope] : ''
                }
                onChange={(e) => setSeverity(e.target.value)}
              >
                <option value="">As the adapter sends it</option>
                {severities.map((severity) => (
                  <option key={severity} value={severity}>
                    {severity}
                  </option>
                ))}
              </SelectField>
              <p className="text-xs text-muted">
                Set before routing, so rules, mutes, the minimum severity, and the color all use it.
              </p>
            </div>
          )}
          {scope && !layout && (
            <div className="space-y-2">
              <p className="text-sm">{scope} uses the layout for every event.</p>
              <Button
                variant="secondary"
                onClick={() => setLayout(layoutForEvent(style.layout ?? {}, knownFields(examples, scope)))}
              >
                Give it its own layout
              </Button>
            </div>
          )}
          {scope && layout && (
            <ConfirmButton onConfirm={removeOwn}>Use the layout for every event</ConfirmButton>
          )}
        </Section>
        {layout && (
          <LayoutEditor
            key={scope}
            layout={layout}
            known={knownFields(examples, scope || undefined)}
            titleError={errors[titlePath]}
            onChange={setLayout}
          />
        )}
        <Section
          title="Icon and severity colors"
          hint="These apply to every event of this source. A layout set to one color does not use the severity colors."
        >
          <TextField
            label="Icon address"
            type="url"
            value={style.icon ?? ''}
            placeholder={info.adapterIcon ?? 'https://'}
            spellCheck={false}
            onChange={(e) => edit({ icon: e.target.value })}
            error={errors.icon}
            hint="An https address that Discord can reach. Empty uses the adapter's icon."
          />
          <div className="flex flex-wrap gap-4">
            {severities.map((severity) => {
              const chosen = style.colors?.[severity];
              const standard = info.adapterColors?.[severity] ?? colorHex(severityColors[severity]);
              return (
                <div key={severity} className="flex items-center gap-2 text-sm">
                  <ColorField
                    label={`Color for ${severity}`}
                    value={chosen ?? standard}
                    onChange={(color) => edit({ colors: { ...style.colors, [severity]: color } })}
                  />
                  {severity}
                  {chosen && (
                    <button
                      type="button"
                      aria-label={`Standard color for ${severity}`}
                      title="Standard color"
                      onClick={() => edit({ colors: { ...style.colors, [severity]: undefined } })}
                      className="text-muted hover:text-ink"
                    >
                      ↺
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </Section>
      </Card>

      <div className="order-1 min-w-0 space-y-3 xl:sticky xl:top-[calc(var(--header-height)+1rem)] xl:order-2">
        <Card className="space-y-3 p-4">
          <h2 className="font-semibold text-white">Preview</h2>
          {!scope && examples.length > 0 && (
            <SelectField
              label="Example"
              value={example?.message.event ?? ''}
              onChange={(e) => setShown(e.target.value)}
            >
              {examples.map(({ message }) => (
                <option key={message.event} value={message.event}>
                  {message.event}
                </option>
              ))}
            </SelectField>
          )}
          {example ? (
            <>
              <EmbedPreview
                embed={renderEmbed(withEventSeverity(example.message, style), {
                  sourceName: info.sourceName,
                  icon: info.adapterIcon,
                  colors: info.adapterColors,
                  style: cleanStyle(style),
                })}
              />
              <p className="text-xs text-muted">
                {example.from === 'message' ? 'The newest message of this event' : "The adapter's sample"}.
                Fields it lacks are filled in from other messages and the adapter's samples.
              </p>
            </>
          ) : (
            <p className="text-sm text-muted">No message of this event is stored to show.</p>
          )}
        </Card>
        {save.error && !inPlace && (
          <ErrorBox>
            {errorMessage(save.error)}
            {Object.entries(errors).map(([path, message]) => (
              <div key={path}>
                {path}: {message}
              </div>
            ))}
          </ErrorBox>
        )}
        {inPlace && <ErrorBox>Not saved. Check the marked field.</ErrorBox>}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!dirty || save.isPending} onClick={() => save.mutate(style)}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
          <Button
            variant="secondary"
            disabled={!dirty || save.isPending}
            onClick={() => {
              setDraft(undefined);
              save.reset();
            }}
          >
            Undo changes
          </Button>
          <ConfirmButton
            variant="ghost"
            disabled={save.isPending || sameStyle(style, {})}
            onConfirm={() => {
              setDraft({});
              save.reset();
            }}
          >
            Reset to standard
          </ConfirmButton>
          {save.isSuccess && !dirty && (
            <span className="text-sm text-ok" role="status">
              Saved; new messages use it
            </span>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={blocker.state === 'blocked'}
        title="Leave without saving?"
        acceptLabel="Discard changes"
        onAccept={() => blocker.proceed?.()}
        onCancel={() => blocker.reset?.()}
      >
        <p>This source's formatting has changes that are not saved yet.</p>
      </ConfirmDialog>
    </div>
  );
}

function SourceFormatting({ id }: { id: string }) {
  const info = useSourceStyle(id);
  if (info.isPending) return <Spinner />;
  if (!info.data) return <ErrorBox>{errorMessage(info.error)}</ErrorBox>;
  return <StyleEditor sourceId={id} info={info.data} />;
}

export function FormattingPage() {
  const sources = useSources();
  const [params, setParams] = useSearchParams();
  const selected = params.get('s') ?? sources.data?.[0]?.id;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Formatting" />
      {sources.isPending && <Spinner />}
      {sources.isError && <ErrorBox>{errorMessage(sources.error)}</ErrorBox>}
      {sources.data?.length === 0 && (
        <Notice>
          There are no sources yet.{' '}
          <Link to="/sources" className="text-accent hover:underline">
            Add one
          </Link>{' '}
          first.
        </Notice>
      )}
      {sources.data && selected && (
        <>
          <div className="max-w-md">
            <SelectField
              label="Source"
              value={selected}
              onChange={(e) => setParams({ s: e.target.value }, { replace: true })}
            >
              {!sources.data.some(({ id }) => id === selected) && (
                <option value={selected}>{selected}</option>
              )}
              {sources.data.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </SelectField>
          </div>
          <SourceFormatting key={selected} id={selected} />
        </>
      )}
    </div>
  );
}
