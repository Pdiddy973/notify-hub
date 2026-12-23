import {
  EXPORT_FORMAT,
  EXPORT_VERSION,
  exportFileSchema,
  HUB_SOURCE_ID,
  SECRET_PLACEHOLDER,
  type ExportFile,
  type ExportRule,
  type ExportSettings,
  type ImportChange,
  type ImportField,
  type ImportPreview,
} from '@notify-hub/shared';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseDocument, stringify } from 'yaml';
import { settingKeys, type Channel, type Database, type Route } from '../db/index.js';
import { generateToken, type Redactor } from '../security/index.js';
import type { SettingsStore } from './settings.js';

const HEADER = ` Notify Hub settings, sources, and routing rules.
 Left out: the bot token, webhook tokens, API keys, the admin login, mutes, adapter files,
 and message history. Secret source options are written as ${SECRET_PLACEHOLDER}.
`;

export interface TransferDeps {
  db: Database;
  settings: SettingsStore;
  redact: Redactor;
  hasAdapter: (type: string) => boolean;
}

// A problem in an import file, with the path of the value.
export class ImportProblem extends Error {
  constructor(readonly issues: { path: string; message: string }[]) {
    super('The file has problems');
  }
}

interface SourceStep {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  config: Record<string, unknown>;
  isNew: boolean;
}

interface RuleStep {
  // The rule to keep or change; absent for a new one.
  id?: number;
  rule: ExportRule;
}

export interface ImportPlan extends ImportPreview {
  settings: ExportSettings;
  sources: SourceStep[];
  // Absent when the file has no rules.
  rules?: RuleStep[];
}

const guildChannels = (db: Database): Channel[] => {
  const guildId = db.getSetting(settingKeys.discordGuildId);
  return db.listChannels().filter((channel) => channel.guildId === guildId);
};

const toRule = (route: Route): ExportRule => ({
  name: route.name,
  sourceId: route.sourceId,
  conditions: route.conditions,
  action: route.action,
  channelId: route.channelId,
  mentions: route.mentions,
  enabled: route.enabled,
  continueMatching: route.continueMatching,
});

// Every channel id in the settings and rules, through one function that can replace it.
function mapChannels(
  file: Pick<ExportFile, 'settings' | 'rules'>,
  map: (id: string) => string,
): Pick<ExportFile, 'settings' | 'rules'> {
  const { hub, updates, ...others } = file.settings;
  const mapField = <T extends object>(group: T, field: keyof T): T => {
    const id = group[field];
    return typeof id === 'string' ? { ...group, [field]: map(id) } : group;
  };
  return {
    settings: {
      ...others,
      ...(hub ? { hub: mapField(mapField(hub, 'alertChannelId'), 'fallbackChannelId') } : {}),
      ...(updates ? { updates: mapField(updates, 'notifyChannelId') } : {}),
    },
    ...(file.rules ? { rules: file.rules.map((rule) => mapField(rule, 'channelId')) } : {}),
  };
}

// Writes the configuration as YAML, without secrets.
export function exportSettings({ db, settings, redact }: TransferDeps): string {
  // Skipped versions belong to this hub's update history.
  const updates: ExportSettings['updates'] & { skippedVersions?: string[] } = { ...settings.updates() };
  delete updates.skippedVersions;
  const sources = db
    .listSources()
    .filter((source) => source.id !== HUB_SOURCE_ID)
    .map(({ id, name, type, enabled }) => {
      const config = JSON.parse(
        redact.body(JSON.stringify(db.getSource(id)?.config ?? {}), 'application/json'),
      ) as Record<string, string>;
      return { id, name, type, enabled, ...(Object.keys(config).length ? { config } : {}) };
    });
  const body = {
    settings: { hub: settings.hub(), discarded: settings.discarded(), backups: settings.backups(), updates },
    rules: db.listRoutes().map(toRule),
  };
  const used = new Set<string>();
  mapChannels(body, (id) => {
    used.add(id);
    return id;
  });
  const channels = guildChannels(db)
    .filter((channel) => used.has(channel.id))
    .map(({ id, name }) => ({ id, name }));
  const text = stringify(
    {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      channels,
      settings: body.settings,
      sources,
      rules: body.rules,
    } satisfies ExportFile,
    { lineWidth: 0, aliasDuplicateObjects: false },
  );
  return `${HEADER.trimEnd()
    .split('\n')
    .map((line) => `#${line}`)
    .join('\n')}\n\n${text}`;
}

// Reads and checks an import file.
export function parseImport(yaml: string): ExportFile {
  const document = parseDocument(yaml, { prettyErrors: true });
  const [error] = document.errors;
  if (error) {
    const line = error.linePos?.[0].line;
    throw new ImportProblem([
      { path: line ? `line ${line}` : '', message: error.message.split('\n')[0]!.replace(/:$/, '') },
    ]);
  }
  let data: unknown;
  try {
    // Aliases are refused, since nested ones can expand to a huge document.
    data = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new ImportProblem([{ path: '', message: 'YAML aliases (& and *) are not supported' }]);
  }
  const result = exportFileSchema.safeParse(data);
  if (!result.success) {
    throw new ImportProblem(
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  return result.data;
}

const show = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return 'none';
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'none';
  if (typeof value === 'object') {
    const parts = Object.entries(value).map(([key, inner]) => `${key}: ${show(inner)}`);
    return parts.length ? parts.join('; ') : 'none';
  }
  return String(value);
};

const ruleFields = [
  'name',
  'sourceId',
  'conditions',
  'action',
  'channelId',
  'mentions',
  'enabled',
  'continueMatching',
] as const satisfies (keyof ExportRule)[];

// Compares a file with the hub: what an import would change, without changing anything.
export function planImport(file: ExportFile, { db, settings, redact, hasAdapter }: TransferDeps): ImportPlan {
  const changes: ImportChange[] = [];
  const warnings = new Set<string>();
  const issues: { path: string; message: string }[] = [];

  // Channels: the same id when this server has it, otherwise the channel with the same name.
  const known = guildChannels(db);
  const names = new Map(known.map((channel) => [channel.id, channel.name]));
  const fileNames = new Map(file.channels.map((channel) => [channel.id, channel.name]));
  const channelLabel = (id: string | null | undefined) => {
    const name = id && (names.get(id) ?? fileNames.get(id));
    return name ? `#${name}` : show(id);
  };
  const mapped = mapChannels(file, (id) => {
    if (names.has(id)) return id;
    const name = fileNames.get(id);
    const matches = known.filter((channel) => channel.name === name);
    if (matches.length === 1) {
      warnings.add(`#${name} has another id in this Discord server; the channel with that name is used.`);
      return matches[0]!.id;
    }
    warnings.add(
      `Channel ${name ? `#${name}` : id} was not found in this Discord server. Sync the channels, or pick another one after the import.`,
    );
    return id;
  });

  // Settings
  const current = {
    hub: settings.hub(),
    discarded: settings.discarded(),
    backups: settings.backups(),
    updates: settings.updates(),
  };
  for (const group of ['hub', 'discarded', 'backups', 'updates'] as const) {
    const before = current[group] as Record<string, unknown>;
    const fields: ImportField[] = [];
    for (const [field, after] of Object.entries(mapped.settings[group] ?? {})) {
      if (after === undefined || isDeepStrictEqual(before[field], after)) continue;
      const text = (value: unknown) =>
        field.endsWith('ChannelId') ? channelLabel(value as string | null) : show(value);
      fields.push({ field, before: text(before[field]), after: text(after) });
    }
    if (fields.length) changes.push({ area: 'settings', action: 'change', label: group, fields });
    if (group === 'hub' && fields.some(({ field }) => field === 'bodyLimitKb')) {
      warnings.add('The new webhook size limit applies after the hub restarts.');
    }
  }

  // Sources
  const existing = new Map(db.listSources().map((source) => [source.id, source]));
  const seen = new Set<string>();
  const sources: SourceStep[] = [];
  file.sources.forEach((source, index) => {
    if (seen.has(source.id)) {
      issues.push({ path: `sources.${index}.id`, message: `${source.id} is in the file twice` });
      return;
    }
    seen.add(source.id);
    const before = existing.get(source.id);
    if (before && before.type !== source.type) {
      issues.push({
        path: `sources.${index}.type`,
        message: `${source.id} is a ${before.type} source in this hub; delete it first to change its type`,
      });
      return;
    }
    if (!hasAdapter(source.type)) {
      warnings.add(
        `There is no ${source.type} adapter, so webhooks for ${source.name} become adapter errors until you add its file.`,
      );
    }
    const oldConfig = db.getSource(source.id)?.config ?? {};
    const config: Record<string, unknown> = source.config ? {} : { ...oldConfig };
    for (const [key, value] of Object.entries(source.config ?? {})) {
      if (value !== SECRET_PLACEHOLDER) config[key] = value;
      else if (key in oldConfig) config[key] = oldConfig[key];
      else warnings.add(`${source.name} needs its ${key} option set again; the file does not contain it.`);
    }
    const step = {
      id: source.id,
      name: source.name,
      type: source.type,
      enabled: source.enabled,
      config,
      isNew: !before,
    };
    const masked = (value: Record<string, unknown>) =>
      show(JSON.parse(redact.body(JSON.stringify(value), 'application/json')));
    const label = `${source.name} (${source.id})`;
    if (!before) {
      changes.push({
        area: 'source',
        action: 'add',
        label,
        fields: [
          { field: 'type', after: source.type },
          { field: 'enabled', after: show(source.enabled) },
          ...(Object.keys(config).length ? [{ field: 'config', after: masked(config) }] : []),
        ],
      });
    } else {
      const fields: ImportField[] = [];
      for (const field of ['name', 'enabled'] as const) {
        if (before[field] !== source[field]) {
          fields.push({ field, before: show(before[field]), after: show(source[field]) });
        }
      }
      if (!isDeepStrictEqual(oldConfig, config)) {
        fields.push({ field: 'config', before: masked(oldConfig), after: masked(config) });
      }
      if (!fields.length) return;
      changes.push({ area: 'source', action: 'change', label, fields });
    }
    sources.push(step);
  });

  // Rules
  let rules: RuleStep[] | undefined;
  if (mapped.rules) {
    const sourceNames = new Map([
      ...[...existing.values()].map((source) => [source.id, source.name] as const),
      ...file.sources.map((source) => [source.id, source.name] as const),
    ]);
    const wanted = mapped.rules.map((rule, index): ExportRule => {
      if (rule.sourceId && !sourceNames.has(rule.sourceId)) {
        issues.push({ path: `rules.${index}.sourceId`, message: `There is no source ${rule.sourceId}` });
      }
      if (rule.action === 'drop') return { ...rule, channelId: null, mentions: [] };
      if (!rule.channelId) {
        issues.push({ path: `rules.${index}.channelId`, message: 'Give the channel to send to' });
      }
      return rule;
    });
    const present = db.listRoutes();
    rules = matchRules(wanted, present);

    const text = (field: (typeof ruleFields)[number], rule: ExportRule) => {
      if (field === 'channelId') return channelLabel(rule.channelId);
      if (field === 'sourceId')
        return rule.sourceId ? (sourceNames.get(rule.sourceId) ?? rule.sourceId) : 'every source';
      return show(rule[field]);
    };
    const label = (rule: ExportRule) =>
      rule.name || `${text('sourceId', rule)} → ${rule.action === 'drop' ? 'drop' : text('channelId', rule)}`;
    const describe = (rule: ExportRule) =>
      (rule.action === 'drop'
        ? (['sourceId', 'conditions', 'action'] as const)
        : (['sourceId', 'conditions', 'channelId'] as const)
      ).map((field) => ({ field, value: text(field, rule) }));
    const byId = new Map(present.map((route) => [route.id, route]));
    for (const { id, rule } of rules) {
      const before = id === undefined ? undefined : toRule(byId.get(id)!);
      if (!before) {
        const fields = describe(rule).map(({ field, value }) => ({ field, after: value }));
        changes.push({ area: 'rule', action: 'add', label: label(rule), fields });
        continue;
      }
      const fields = ruleFields
        .filter((field) => !isDeepStrictEqual(before[field], rule[field]))
        .map((field) => ({ field, before: text(field, before), after: text(field, rule) }));
      if (fields.length) changes.push({ area: 'rule', action: 'change', label: label(rule), fields });
    }
    const kept = rules.flatMap(({ id }) => (id === undefined ? [] : [id]));
    const keptSet = new Set(kept);
    for (const route of present.filter(({ id }) => !keptSet.has(id))) {
      const rule = toRule(route);
      const fields = describe(rule).map(({ field, value }) => ({ field, before: value }));
      changes.push({ area: 'rule', action: 'remove', label: label(rule), fields });
    }
    const currentOrder = present.map(({ id }) => id).filter((id) => keptSet.has(id));
    if (!isDeepStrictEqual(kept, currentOrder)) {
      const order = (ids: number[]) => ids.map((id) => label(toRule(byId.get(id)!))).join(', ');
      changes.push({
        area: 'rule',
        action: 'change',
        label: 'Order of the rules',
        fields: [{ field: 'order', before: order(currentOrder), after: order(kept) }],
      });
    }
  }

  if (issues.length) throw new ImportProblem(issues);
  const steps = { settings: mapped.settings, sources, ...(rules ? { rules } : {}) };
  const preview = { changes, warnings: [...warnings] };
  // Covers the values and the current state, so a change to either gives another plan.
  const plan = createHash('sha256').update(JSON.stringify({ steps, preview })).digest('hex');
  return { ...steps, ...preview, plan };
}

// Pairs the file's rules with existing ones, so a rule that stays keeps its id and mutes:
// first equal rules, then rules with the same name and source.
function matchRules(wanted: ExportRule[], present: Route[]): RuleStep[] {
  const free = [...present];
  const take = (matches: (route: Route) => boolean): number | undefined => {
    const index = free.findIndex(matches);
    return index < 0 ? undefined : free.splice(index, 1)[0]!.id;
  };
  const steps = wanted.map((rule): RuleStep => {
    const id = take((route) => isDeepStrictEqual(toRule(route), rule));
    return id === undefined ? { rule } : { id, rule };
  });
  return steps.map((step) => {
    if (step.id !== undefined || !step.rule.name) return step;
    const id = take((route) => route.name === step.rule.name && route.sourceId === step.rule.sourceId);
    return id === undefined ? step : { ...step, id };
  });
}

// Makes the planned changes in one transaction. New sources get a new token.
export function applyImport(plan: ImportPlan, { db, settings }: Pick<TransferDeps, 'db' | 'settings'>) {
  db.transaction(() => {
    const { hub, discarded, backups, updates } = plan.settings;
    if (hub) settings.updateHub(hub);
    if (discarded) settings.updateDiscarded(discarded);
    if (backups) settings.updateBackups(backups);
    if (updates) settings.updateUpdates(updates);

    for (const { isNew, id, type, ...changes } of plan.sources) {
      if (isNew) db.createSource({ id, type, ...changes, token: generateToken() });
      else db.updateSource(id, changes);
    }

    if (!plan.rules) return;
    const ids = plan.rules.map(({ id, rule }) => {
      if (id === undefined) return db.insertRoute(rule).id;
      db.updateRoute(id, rule);
      return id;
    });
    const kept = new Set(ids);
    for (const { id } of db.listRoutes()) {
      if (kept.has(id)) continue;
      db.deleteRoute(id);
      db.deleteMutesFor('route', String(id));
    }
    db.reorderRoutes(ids);
  });
}
