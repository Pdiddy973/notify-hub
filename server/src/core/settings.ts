import {
  backupSettingsSchema,
  defaultBackupSettings,
  defaultDiscardedSettings,
  defaultUpdateSettings,
  defaultHubSettings,
  discardedSettingsSchema,
  hubSettingsSchema,
  updateSettingsSchema,
  type BackupSettings,
  type DiscardedSettings,
  type UpdateSettings,
  type HubSettings,
} from '@notify-hub/shared';
import type { z } from 'zod';
import { SHARED_APPS, type SharedApps } from '../adapters/definition.js';
import type { Database } from '../db/index.js';

const keys = {
  hub: 'hub.settings',
  discarded: 'discarded.settings',
  backups: 'backups.settings',
  updates: 'updates.settings',
  // Encrypted, since it holds API keys.
  sharedApps: 'apps.shared',
} as const;

// Reads a JSON settings group; missing or invalid fields fall back to the defaults.
function readGroup<T extends object>(db: Database, key: string, schema: z.ZodObject, defaults: T): T {
  const raw = db.getSetting(key);
  if (!raw) return { ...defaults };
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return { ...defaults };
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return { ...defaults };
  const merged: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  for (const [field, value] of Object.entries(stored)) {
    const fieldSchema = schema.shape[field];
    if (fieldSchema?.safeParse(value).success) merged[field] = value;
  }
  return merged as T;
}

export interface SettingsStore {
  hub(): HubSettings;
  updateHub(changes: Partial<HubSettings>): HubSettings;
  discarded(): DiscardedSettings;
  updateDiscarded(changes: Partial<DiscardedSettings>): DiscardedSettings;
  backups(): BackupSettings;
  updateBackups(changes: Partial<BackupSettings>): BackupSettings;
  updates(): UpdateSettings;
  updateUpdates(changes: Partial<UpdateSettings>): UpdateSettings;
  sharedApps(): SharedApps;
  setSharedApps(apps: SharedApps): void;
}

// Keeps only known apps with text values.
function readSharedApps(raw: string | undefined): SharedApps {
  let stored: unknown;
  try {
    stored = JSON.parse(raw ?? '{}');
  } catch {
    return {};
  }
  const apps: SharedApps = {};
  for (const app of Object.keys(SHARED_APPS) as (keyof typeof SHARED_APPS)[]) {
    const value = (stored as Record<string, { url?: unknown; key?: unknown } | undefined>)?.[app];
    if (typeof value?.url === 'string' && typeof value.key === 'string') {
      apps[app] = { url: value.url, key: value.key };
    }
  }
  return apps;
}

export function createSettingsStore(db: Database): SettingsStore {
  const store: SettingsStore = {
    hub: () => readGroup(db, keys.hub, hubSettingsSchema, defaultHubSettings),
    updateHub(changes) {
      const before = store.hub();
      const next = { ...before, ...changes };
      db.setSetting(keys.hub, JSON.stringify(next));
      // Masking another field changes the message keys made from it, so the old ones never return.
      if (JSON.stringify(next.redactTerms) !== JSON.stringify(before.redactTerms)) db.deleteHeartbeatKeys();
      return next;
    },
    discarded: () => readGroup(db, keys.discarded, discardedSettingsSchema, defaultDiscardedSettings),
    updateDiscarded(changes) {
      const next = { ...store.discarded(), ...changes };
      db.setSetting(keys.discarded, JSON.stringify(next));
      return next;
    },
    backups: () => readGroup(db, keys.backups, backupSettingsSchema, defaultBackupSettings),
    updateBackups(changes) {
      const next = { ...store.backups(), ...changes };
      db.setSetting(keys.backups, JSON.stringify(next));
      return next;
    },
    updates: () => readGroup(db, keys.updates, updateSettingsSchema, defaultUpdateSettings),
    updateUpdates(changes) {
      const next = { ...store.updates(), ...changes };
      db.setSetting(keys.updates, JSON.stringify(next));
      return next;
    },
    sharedApps: () => readSharedApps(db.getSetting(keys.sharedApps)),
    setSharedApps(apps) {
      db.setSetting(keys.sharedApps, JSON.stringify(apps), { encrypted: true });
    },
  };
  return store;
}
