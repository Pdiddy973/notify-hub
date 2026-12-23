import type { SettingsInfo } from '@notify-hub/shared';
import { useMutation } from '@tanstack/react-query';
import {
  useId,
  useState,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { Button, ErrorBox, fieldClass, Spinner, Toggle } from '../../components/ui';
import { ApiRequestError, errorMessage } from '../../lib/api';
import { useSettings } from '../../lib/queries';
import { useUnsaved } from './unsaved';

// Stacks a section's groups with a line between them.
export function Groups({ children }: { children: ReactNode }) {
  return <div className="divide-y divide-line">{children}</div>;
}

// A titled group of rows, with optional buttons beside the title.
export function Group({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="space-y-3 p-4 sm:px-6 sm:py-5">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id={titleId} className="font-semibold text-white">
            {title}
          </h2>
          {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

// One setting: label and hint on the left, control on the right.
function Row({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-x-10 gap-y-2 py-1 md:grid-cols-[minmax(0,24rem)_minmax(0,1fr)] md:items-center">
      <div className="min-w-0">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-sm text-ink">
            {label}
          </label>
        ) : (
          <span className="text-sm text-ink">{label}</span>
        )}
        {hint && <div className="mt-0.5 text-xs text-muted">{hint}</div>}
      </div>
      <div className="min-w-0 space-y-1">
        {children}
        {error && <p className="text-sm text-bad">{error}</p>}
      </div>
    </div>
  );
}

interface RowProps {
  label: string;
  hint?: ReactNode;
  error?: string;
}

const controlClass = (error: string | undefined, width: string) =>
  `${fieldClass} ${width} ${error ? 'border-bad' : ''}`;

export function TextRow({
  label,
  hint,
  error,
  onChange,
  ...props
}: RowProps & { onChange: (value: string) => void } & Omit<
    InputHTMLAttributes<HTMLInputElement>,
    'onChange'
  >) {
  const id = useId();
  return (
    <Row label={label} htmlFor={id} hint={hint} error={error}>
      <input
        id={id}
        spellCheck={false}
        {...props}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={Boolean(error)}
        className={controlClass(error, 'max-w-md')}
      />
    </Row>
  );
}

export function NumberRow({
  label,
  hint,
  error,
  unit,
  onChange,
  ...props
}: RowProps & { unit?: string; onChange: (value: string) => void } & Omit<
    InputHTMLAttributes<HTMLInputElement>,
    'onChange'
  >) {
  const id = useId();
  return (
    <Row label={label} htmlFor={id} hint={hint} error={error}>
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="number"
          {...props}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={Boolean(error)}
          className={controlClass(error, 'max-w-28')}
        />
        {unit && <span className="text-sm text-muted">{unit}</span>}
      </div>
    </Row>
  );
}

export function TextAreaRow({
  label,
  hint,
  error,
  onChange,
  ...props
}: RowProps & { onChange: (value: string) => void } & Omit<
    TextareaHTMLAttributes<HTMLTextAreaElement>,
    'onChange'
  >) {
  const id = useId();
  return (
    <Row label={label} htmlFor={id} hint={hint} error={error}>
      <textarea
        id={id}
        spellCheck={false}
        {...props}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={Boolean(error)}
        className={controlClass(error, 'max-w-md')}
      />
    </Row>
  );
}

export function SelectRow({
  label,
  hint,
  error,
  onChange,
  children,
  ...props
}: RowProps & { onChange: (value: string) => void } & Omit<
    SelectHTMLAttributes<HTMLSelectElement>,
    'onChange'
  >) {
  const id = useId();
  return (
    <Row label={label} htmlFor={id} hint={hint} error={error}>
      <select
        id={id}
        {...props}
        onChange={(e) => onChange(e.target.value)}
        className={controlClass(error, 'max-w-md')}
      >
        {children}
      </select>
    </Row>
  );
}

export function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Row label={label} hint={hint}>
      <Toggle label={label} hideLabel checked={checked} onChange={onChange} />
    </Row>
  );
}

// Loads the hub settings, then renders the groups that edit them.
export function WithSettings({ children }: { children: (settings: SettingsInfo) => ReactNode }) {
  const settings = useSettings();
  if (settings.data) return <Groups>{children(settings.data)}</Groups>;
  return <Loading error={settings.error} />;
}

export function Loading({ error }: { error: unknown }) {
  return <div className="p-4 sm:p-6">{error ? <ErrorBox>{errorMessage(error)}</ErrorBox> : <Spinner />}</div>;
}

type Values = Record<string, string | boolean>;

export interface SettingsFormState<T extends Values> {
  values: T;
  // Field path to message from the last save.
  errors: Record<string, string>;
  set: <K extends keyof T>(key: K) => (value: T[K]) => void;
  dirty: boolean;
  saving: boolean;
  saved: boolean;
  error: unknown;
  save: () => void;
  discard: () => void;
}

// Keeps edits on top of the saved values, so fields not edited follow the server.
export function useSettingsForm<T extends Values, R>({
  saved,
  submit,
  onSaved,
}: {
  saved: T;
  submit: (values: T) => Promise<R>;
  // Puts the result in the query cache.
  onSaved: (result: R) => void;
}): SettingsFormState<T> {
  const [edits, setEdits] = useState<Partial<T>>({});
  const values = { ...saved, ...edits };
  const mutation = useMutation({
    mutationFn: () => submit(values),
    onSuccess: (result) => {
      onSaved(result);
      setEdits({});
    },
  });
  return {
    values,
    errors: mutation.error instanceof ApiRequestError ? mutation.error.fieldErrors() : {},
    set: (key) => (value) => {
      mutation.reset();
      setEdits((current) => ({ ...current, [key]: value }));
    },
    dirty: Object.keys(edits).some((key) => values[key] !== saved[key]),
    saving: mutation.isPending,
    saved: mutation.isSuccess,
    error: mutation.error,
    save: () => mutation.mutate(),
    discard: () => {
      mutation.reset();
      setEdits({});
    },
  };
}

// The groups of one form. A bar with Save and Discard shows while there are unsaved changes.
export function SettingsForm<T extends Values>({
  form,
  children,
}: {
  form: SettingsFormState<T>;
  children: ReactNode;
}) {
  useUnsaved(form.dirty);
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (form.dirty && !form.saving) form.save();
      }}
    >
      <fieldset disabled={form.saving} className="min-w-0">
        <Groups>{children}</Groups>
      </fieldset>
      {form.dirty && (
        <div className="sticky bottom-0 flex flex-wrap items-center gap-3 rounded-b-lg border-t border-line bg-raised px-4 py-3 sm:px-6">
          {form.error ? (
            <span role="alert" className="text-sm text-bad">
              Not saved: {errorMessage(form.error)}
            </span>
          ) : (
            <span className="text-sm text-ink">Unsaved changes</span>
          )}
          <div className="ml-auto flex gap-2">
            <Button variant="ghost" onClick={form.discard} disabled={form.saving}>
              Discard
            </Button>
            <Button type="submit" disabled={form.saving}>
              {form.saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      )}
      <p
        role="status"
        className={form.saved && !form.dirty ? 'px-4 pb-4 text-sm text-ok sm:px-6' : 'sr-only'}
      >
        {form.saved && !form.dirty ? 'Saved' : ''}
      </p>
    </form>
  );
}
