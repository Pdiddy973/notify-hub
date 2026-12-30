import {
  EXPORT_FORMAT,
  EXPORT_VERSION,
  exportFileSchema,
  HUB_SOURCE_ID,
  HUB_SOURCE_NAME,
  SECRET_PLACEHOLDER,
  type ExportFile,
  type ExportRule,
  type ExportSettings,
  type ImportChange,
  type ImportField,
  type ImportPreview,
  type MinSeverity,
  type OptionValue,
  type SourceStyle,
  isWebhookDestination,
} from '@notify-hub/shared';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseDocument, stringify } from 'yaml';
import { settingKeys, type Channel, type Database, type Route } from '../db/index.js';
import { optionProblem, type ConfigField } from '../adapters/definition.js';
import { createRedactor, defaultRedactTerms, generateToken } from '../security/index.js';
import { webhookChannels, type SettingsStore } from './settings.js';

const HEADER = ` Notify Hub settings, sources, and routing rules.
 Left out: the bot token, webhook tokens, the admin login, mutes, adapter files, and message
 history. Source options that may be secret are written as ${SECRET_PLACEHOLDER}.
`;

export interface TransferDeps {
  db: Database;
  settings: SettingsStore;
  // The options an adapter declares; undefined when it is not loaded.
  adapterOptions: (type: string) => Record<string, ConfigField> | undefined;
}

// Wider than for payloads: hiding a harmless option costs less than exporting a key.
const secretNames = createRedactor([...defaultRedactTerms, 'key', 'pass', 'auth', 'login', 'pin']);

// True for a URL that may hold a login, or that has a secret-looking query parameter. Any @
// after the scheme counts, because URL parsing accepts logins in many malformed addresses.
function hasUrlSecret(value: string): boolean {
  if (/(:\/\/|https?:).*@/is.test(value)) return true;
  // URL parsing ignores tabs and line breaks.
  const query = value
    .replace(/[\t\r\n]/g, '')
    .split('?')
    .slice(1)
    .join('&');
  return [...new URLSearchParams(query).keys()].some((name) => secretNames.isSecret(name));
}

// True when an option may be shown: the adapter declares it and does not mark it as secret,
// and neither its name nor its value looks like one. True and false are never secret.
export function isOpenOption(name: string, value: unknown, field: ConfigField | undefined): boolean {
  if (typeof value === 'boolean') return !field?.secret;
  return (
    field !== undefined &&
    !field.secret &&
    !secretNames.isSecret(name) &&
    (typeof value === 'number' || (typeof value === 'string' && !hasUrlSecret(value)))
  );
}

// Protocol, host, and port of an address, or empty.
const originOf = (value: unknown) =>
  typeof value === 'string' && URL.canParse(value) ? new URL(value).origin : '';

// The saved secrets that must be entered again because the address they go to is now another
// one, so a key never reaches a host it was not entered for. A secret that names no address
// goes with every address. entered lists the options given with this change.
// Without the adapter's declarations every address counts, and every value kept from before that
// is not an address may be secret.
export function outdatedSecrets(
  declared: Record<string, ConfigField> | undefined,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  entered: string[],
): string[] {
  const fieldOf = (name: string) => (declared && Object.hasOwn(declared, name) ? declared[name] : undefined);
  const names = Object.keys(declared ?? { ...before, ...after });
  const moved = names.filter((name) => {
    const field = fieldOf(name);
    if (field && field.type !== 'url') return false;
    const old = originOf(before[name] ?? field?.default);
    return old !== '' && old !== originOf(after[name] ?? field?.default);
  });
  if (!moved.length) return [];
  return names.filter((name) => {
    const field = fieldOf(name);
    const isAddress = field ? field.type === 'url' : originOf(after[name]) !== '';
    return (
      !isAddress &&
      Object.hasOwn(before, name) &&
      Object.hasOwn(after, name) &&
      !entered.includes(name) &&
      !isOpenOption(name, after[name], field) &&
      (field?.sentTo === undefined || moved.includes(field.sentTo))
    );
  });
}

// Replaces options that may be secret. Only options that isOpenOption allows are shown.
function maskOptions(
  config: Record<string, unknown>,
  declared: Record<string, ConfigField> = {},
): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(config).map(([name, value]) => {
      const field = Object.hasOwn(declared, name) ? declared[name] : undefined;
      return [name, isOpenOption(name, value, field) ? (value as OptionValue) : SECRET_PLACEHOLDER];
    }),
  );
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
  // Absent keeps the hub's value.
  onlyChanges?: boolean;
  remindMinutes?: number;
  heartbeatMinutes?: number;
  minSeverity?: MinSeverity;
  style?: SourceStyle;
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

// The bot's channels and the saved webhooks; webhook URLs are never exported, only names.
const destinations = (db: Database, settings: TransferDeps['settings']): { id: string; name: string }[] => [
  ...guildChannels(db),
  ...webhookChannels(settings),
];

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
export function exportSettings({ db, settings, adapterOptions }: TransferDeps): string {
  // Skipped versions belong to this hub's update history.
  const updates: ExportSettings['updates'] & { skippedVersions?: string[] } = { ...settings.updates() };
  delete updates.skippedVersions;
  const sources = db
    .listSources()
    .filter((source) => source.id !== HUB_SOURCE_ID)
    .map(({ id, name, type, enabled, onlyChanges, remindMinutes, heartbeatMinutes, minSeverity }) => {
      const source = db.getSource(id);
      const config = maskOptions(source?.config ?? {}, adapterOptions(type));
      return {
        id,
        name,
        type,
        enabled,
        ...(onlyChanges === undefined ? {} : { onlyChanges }),
        // Written also when not set, so importing the file turns them off again.
        remindMinutes: remindMinutes ?? postingDefaults.remindMinutes,
        heartbeatMinutes: heartbeatMinutes ?? postingDefaults.heartbeatMinutes,
        minSeverity: minSeverity ?? postingDefaults.minSeverity,
        style: source?.style ?? {},
        config,
      };
    });
  const hub: ExportSettings['hub'] = { ...settings.hub() };
  // Left out rather than masked: a field missing from the file keeps its value on import.
  if (hub.webhookBaseUrl && hasUrlSecret(hub.webhookBaseUrl)) delete hub.webhookBaseUrl;
  const body = {
    settings: { hub, discarded: settings.discarded(), backups: settings.backups(), updates },
    rules: db.listRoutes().map(toRule),
  };
  const used = new Set<string>();
  mapChannels(body, (id) => {
    used.add(id);
    return id;
  });
  const channels = destinations(db, settings)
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
  if (Array.isArray(value)) return value.length ? value.map(showItem).join(', ') : 'none';
  if (typeof value === 'object') {
    const parts = Object.entries(value).map(([key, inner]) => `${key}: ${show(inner)}`);
    return parts.length ? parts.join('; ') : 'none';
  }
  return String(value);
};

const showItem = (value: unknown): string =>
  value !== null && typeof value === 'object' ? `(${show(value)})` : String(value);

// The parts of a style that differ, with one row per event layout.
function styleChanges(before: SourceStyle = {}, after: SourceStyle = {}): ImportField[] {
  const parts = ({ events = {}, ...rest }: SourceStyle): Record<string, unknown> => ({
    ...rest,
    ...Object.fromEntries(Object.entries(events).map(([event, layout]) => [`events.${event}`, layout])),
  });
  const [from, to] = [parts(before), parts(after)];
  // A layout without any choice still replaces the layout for every event.
  const text = (value: unknown) =>
    value !== undefined && isDeepStrictEqual(value, {}) ? 'standard' : show(value);
  return [...new Set([...Object.keys(from), ...Object.keys(to)])]
    .filter((part) => !isDeepStrictEqual(from[part], to[part]))
    .map((part) => ({ field: `style.${part}`, before: text(from[part]), after: text(to[part]) }));
}

// Posting settings of a source.
const postingFields = ['onlyChanges', 'remindMinutes', 'heartbeatMinutes', 'minSeverity'] as const;
// What a source without a setting does; onlyChanges depends on its adapter.
const postingDefaults: {
  onlyChanges?: boolean;
  remindMinutes: number;
  heartbeatMinutes: number;
  minSeverity: MinSeverity;
} = { remindMinutes: 0, heartbeatMinutes: 0, minSeverity: 'debug' };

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
export function planImport(file: ExportFile, { db, settings, adapterOptions }: TransferDeps): ImportPlan {
  const changes: ImportChange[] = [];
  const warnings = new Set<string>();
  const issues: { path: string; message: string }[] = [];

  // Channels: the same id when this server has it, otherwise the channel with the same name.
  // Webhooks: the same id when this hub has it, otherwise the webhook with the same name.
  const known = destinations(db, settings);
  const names = new Map(known.map((channel) => [channel.id, channel.name]));
  const fileNames = new Map(file.channels.map((channel) => [channel.id, channel.name]));
  const label = (id: string, name: string) => (isWebhookDestination(id) ? `Webhook ${name}` : `#${name}`);
  const channelLabel = (id: string | null | undefined) => {
    const name = id && (names.get(id) ?? fileNames.get(id));
    return id && name ? label(id, name) : show(id);
  };
  const missingWebhooks = new Set<string>();
  const mapped = mapChannels(file, (id) => {
    const name = fileNames.get(id);
    const webhook = isWebhookDestination(id);
    // Webhook ids are counted per hub, so an id alone does not name the same webhook here.
    if (names.has(id) && (!webhook || names.get(id) === name)) return id;
    const matches = known.filter(
      (channel) => channel.name === name && isWebhookDestination(channel.id) === webhook,
    );
    if (matches.length === 1) {
      warnings.add(
        webhook
          ? `Webhook ${name} has another id in this hub; the webhook with that name is used.`
          : `#${name} has another id in this Discord server; the channel with that name is used.`,
      );
      return matches[0]!.id;
    }
    // A kept webhook id could later belong to a webhook added here, so the import stops instead.
    if (webhook) {
      missingWebhooks.add(name ?? id);
      return id;
    }
    warnings.add(
      `Channel ${name ? `#${name}` : id} was not found in this Discord server. Sync the channels, or pick another one after the import.`,
    );
    return id;
  });
  for (const name of missingWebhooks) {
    issues.push({
      path: 'channels',
      message: `Webhook ${name} was not found in this hub, or more than one webhook has that name. Add or rename it under Settings, Webhooks, then import again.`,
    });
  }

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
        message: `${source.id} is a ${before.type} source in this hub; change its type on the Sources page first`,
      });
      return;
    }
    const options = adapterOptions(source.type);
    if (!options) {
      warnings.add(
        `There is no ${source.type} adapter, so webhooks for ${source.name} become adapter errors until you add its file.`,
      );
    }
    const saved = db.getSource(source.id);
    const oldConfig = saved?.config ?? {};
    for (const [key, value] of Object.entries(source.config ?? {})) {
      const field = options && Object.hasOwn(options, key) ? options[key] : undefined;
      // A value the hub already has never blocks an import.
      if (!field || value === SECRET_PLACEHOLDER || value === oldConfig[key]) continue;
      const problem = optionProblem(field, value);
      if (problem) issues.push({ path: `sources.${index}.config.${key}`, message: problem });
    }
    const config: Record<string, unknown> = source.config ? {} : { ...oldConfig };
    for (const [key, value] of Object.entries(source.config ?? {})) {
      if (value !== SECRET_PLACEHOLDER) config[key] = value;
      else if (key in oldConfig) config[key] = oldConfig[key];
      else warnings.add(`${source.name} needs its ${key} option set again; the file does not contain it.`);
    }
    const inFile = Object.entries(source.config ?? {})
      .filter(([, value]) => value !== SECRET_PLACEHOLDER)
      .map(([key]) => key);
    for (const key of outdatedSecrets(options, oldConfig, config, inFile)) {
      delete config[key];
      warnings.add(
        `${source.name} needs its ${key} option set again, because the address it goes to changes.`,
      );
    }
    const step = {
      id: source.id,
      name: source.name,
      type: source.type,
      enabled: source.enabled,
      ...(source.onlyChanges === undefined ? {} : { onlyChanges: source.onlyChanges }),
      ...(source.remindMinutes === undefined ? {} : { remindMinutes: source.remindMinutes }),
      ...(source.heartbeatMinutes === undefined ? {} : { heartbeatMinutes: source.heartbeatMinutes }),
      ...(source.minSeverity === undefined ? {} : { minSeverity: source.minSeverity }),
      ...(source.style === undefined ? {} : { style: source.style }),
      config,
      isNew: !before,
    };
    const masked = (value: Record<string, unknown>) => show(maskOptions(value, options));
    const label = `${source.name} (${source.id})`;
    if (!before) {
      changes.push({
        area: 'source',
        action: 'add',
        label,
        fields: [
          { field: 'type', after: source.type },
          { field: 'enabled', after: show(source.enabled) },
          ...postingFields
            .filter((field) => source[field] !== undefined && source[field] !== postingDefaults[field])
            .map((field) => ({ field, after: show(source[field]) })),
          ...styleChanges({}, source.style).map(({ field, after }) => ({ field, after })),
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
      for (const field of postingFields) {
        const old = before[field] ?? postingDefaults[field];
        if (source[field] === undefined || source[field] === old) continue;
        fields.push({
          field,
          before: old === undefined ? 'default' : show(old),
          after: show(source[field]),
        });
      }
      if (source.style) fields.push(...styleChanges(saved?.style, source.style));
      if (!isDeepStrictEqual(oldConfig, config)) {
        const [from, to] = [masked(oldConfig), masked(config)];
        fields.push({ field: 'config', before: from, after: from === to ? `${to} (new value)` : to });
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
      [HUB_SOURCE_ID, HUB_SOURCE_NAME] as const,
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
    // What a rule does; settings most rules leave alone are listed only when set.
    const describe = (rule: ExportRule) =>
      ruleFields
        .filter((field) => {
          if (field === 'name') return false;
          if (field === 'action') return rule.action === 'drop';
          if (field === 'channelId') return rule.action === 'send';
          if (field === 'mentions') return rule.mentions.length > 0;
          if (field === 'enabled') return !rule.enabled;
          if (field === 'continueMatching') return rule.continueMatching;
          return true;
        })
        .map((field) => ({ field, value: text(field, rule) }));
    const muted = new Set(
      db
        .listActiveMutes(new Date().toISOString())
        .filter((mute) => mute.scope === 'route')
        .map((mute) => mute.target),
    );
    const byId = new Map(present.map((route) => [route.id, route]));
    for (const [index, { id, rule }] of rules.entries()) {
      const before = id === undefined ? undefined : toRule(byId.get(id)!);
      if (!before) {
        const fields = [
          { field: 'position', after: `${index + 1} of ${rules.length}` },
          ...describe(rule).map(({ field, value }) => ({ field, after: value })),
        ];
        changes.push({ area: 'rule', action: 'add', label: label(rule), fields });
        continue;
      }
      const fields = ruleFields
        .filter((field) => !isDeepStrictEqual(before[field], rule[field]))
        .map((field) => ({ field, before: text(field, before), after: text(field, rule) }));
      if (!fields.length) continue;
      changes.push({ area: 'rule', action: 'change', label: label(rule), fields });
      if (muted.has(String(id))) warnings.add(`The rule ${label(rule)} is muted and stays muted.`);
    }
    const kept = rules.flatMap(({ id }) => (id === undefined ? [] : [id]));
    const keptSet = new Set(kept);
    for (const route of present.filter(({ id }) => !keptSet.has(id))) {
      const rule = toRule(route);
      const fields = describe(rule).map(({ field, value }) => ({ field, before: value }));
      changes.push({ area: 'rule', action: 'remove', label: label(rule), fields });
      if (muted.has(String(route.id))) {
        warnings.add(`The rule ${label(rule)} is muted; removing it also ends its mute.`);
      }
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
// first equal rules, then rules with the same name and source, then rules where only one on
// each side has the same source and channel, or the same source and conditions.
function matchRules(wanted: ExportRule[], present: Route[]): RuleStep[] {
  const free = new Map(present.map((route) => [route.id, toRule(route)]));
  const steps: RuleStep[] = wanted.map((rule) => ({ rule }));
  const pair = (matches: (a: ExportRule, b: ExportRule) => boolean, onlyIfUnique: boolean) => {
    for (const step of steps) {
      if (step.id !== undefined) continue;
      const ids = [...free].filter(([, rule]) => matches(rule, step.rule)).map(([id]) => id);
      const rivals = steps.filter(({ id, rule }) => id === undefined && matches(rule, step.rule));
      if (!ids.length || (onlyIfUnique && (ids.length > 1 || rivals.length > 1))) continue;
      step.id = ids[0]!;
      free.delete(step.id);
    }
  };
  const alike = (a: ExportRule, b: ExportRule) => a.sourceId === b.sourceId && a.action === b.action;
  pair((a, b) => isDeepStrictEqual(a, b), false);
  pair((a, b) => a.name !== '' && a.name === b.name && a.sourceId === b.sourceId, false);
  pair((a, b) => alike(a, b) && a.action === 'send' && a.channelId === b.channelId, true);
  pair((a, b) => alike(a, b) && isDeepStrictEqual(a.conditions, b.conditions), true);
  return steps;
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
      if (changes.onlyChanges === false) db.clearStates(id);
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
