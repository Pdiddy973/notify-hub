import {
  importApplySchema,
  importPreviewSchema,
  type ImportPreview,
  type ImportResult,
} from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import type { AdapterRegistry } from '../adapters/index.js';
import type { BackupManager } from '../backups/index.js';
import type { SettingsStore } from '../core/settings.js';
import {
  applyImport,
  exportSettings,
  ImportProblem,
  parseImport,
  planImport,
  type ImportPlan,
} from '../core/transfer.js';
import type { Database } from '../db/index.js';
import type { UpdateManager } from '../updates/index.js';
import { adaptersReady } from './adapters.js';
import { answerBackup } from './backups.js';
import { applyDiscardLimits, checkExemptRanges } from './discarded.js';
import { ApiProblem, parseWith } from './errors.js';
import { checkTrustedProxies } from './settings.js';

export interface TransferRouteDeps {
  db: Database;
  settings: SettingsStore;
  adapters: AdapterRegistry;
  backups?: BackupManager;
  updates?: UpdateManager;
}

export function registerTransferRoutes(
  api: FastifyInstance,
  { db, settings, adapters, backups, updates }: TransferRouteDeps,
) {
  const deps = {
    db,
    settings,
    adapterOptions: (type: string) => adapters.get(type)?.config,
  };

  const plan = async (yaml: string): Promise<ImportPlan> => {
    await adaptersReady(adapters);
    try {
      const file = parseImport(yaml);
      checkTrustedProxies(file.settings.hub?.trustedProxies, 'settings.hub.');
      checkExemptRanges(file.settings.discarded?.exemptRanges, 'settings.discarded.');
      return planImport(file, deps);
    } catch (error) {
      if (error instanceof ImportProblem) throw new ApiProblem(400, error.message, error.issues);
      throw error;
    }
  };

  api.get('/export', async (request, reply) => {
    // Options of an adapter that is not loaded count as secret.
    await adaptersReady(adapters);
    const yaml = exportSettings(deps);
    request.log.info('Settings exported');
    const day = new Date().toISOString().slice(0, 10);
    return reply
      .header('content-type', 'application/yaml; charset=utf-8')
      .header('content-disposition', `attachment; filename="notify-hub-settings-${day}.yaml"`)
      .header('cache-control', 'no-store')
      .send(yaml);
  });

  api.post('/import/preview', async (request): Promise<ImportPreview> => {
    const { changes, warnings, plan: id } = await plan(parseWith(importPreviewSchema, request.body).yaml);
    return { changes, warnings, plan: id };
  });

  // Takes a backup first, then makes exactly the changes the preview showed.
  api.post('/import', async (request): Promise<ImportResult> => {
    const { yaml, plan: seen } = parseWith(importApplySchema, request.body);
    const checked = async () => {
      const next = await plan(yaml);
      if (next.plan !== seen) {
        throw new ApiProblem(409, 'The hub changed since the preview; preview the file again');
      }
      return next;
    };
    const { changes } = await checked();
    if (!changes.length) throw new ApiProblem(409, 'The hub already matches this file');
    const backup = backups && (await answerBackup(() => backups.backUpNow('Before importing settings')));
    // The backup takes a moment, so the plan is checked again.
    const final = await checked();
    applyImport(final, deps);

    if (final.settings.discarded) applyDiscardLimits(db, settings.discarded());
    backups?.settingsChanged();
    updates?.settingsChanged();
    request.log.info({ changes: changes.length }, 'Settings imported');
    return {
      changes: changes.length,
      newSources: final.sources.filter(({ isNew }) => isNew).map(({ id, name }) => ({ id, name })),
      ...(backup ? { backup: backup.name } : {}),
    };
  });
}
