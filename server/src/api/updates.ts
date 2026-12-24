import {
  applyUpdateSchema,
  skipUpdateSchema,
  updateUpdateSettingsSchema,
  type ApplyStarted,
  type UpdateSettings,
  type UpdateStatus,
} from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import { BackupProblem } from '../backups/index.js';
import { MaintenanceBusy } from '../core/maintenance.js';
import type { SettingsStore } from '../core/settings.js';
import { GitHubProblem } from '../updates/github.js';
import { UpdateProblem, type UpdateManager } from '../updates/index.js';
import { ApiProblem, parseWith } from './errors.js';

export interface UpdateRouteDeps {
  // Absent when the hub has no data folder.
  updates?: UpdateManager;
  settings: SettingsStore;
}

// Turns update, backup, and lock errors into API answers.
async function answer<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof UpdateProblem || error instanceof BackupProblem) {
      throw new ApiProblem(error.statusCode, error.message);
    }
    if (error instanceof MaintenanceBusy) throw new ApiProblem(409, error.message);
    if (error instanceof GitHubProblem) throw new ApiProblem(502, error.message);
    throw error;
  }
}

export function registerUpdateRoutes(api: FastifyInstance, { updates, settings }: UpdateRouteDeps) {
  const manager = (): UpdateManager => {
    if (!updates) throw new ApiProblem(503, 'Updates are not available: the hub has no data folder');
    return updates;
  };

  api.get('/updates', async (): Promise<UpdateStatus> => manager().status());

  api.post('/updates/check', async (): Promise<UpdateStatus> => answer(() => manager().check()));

  api.post('/updates/apply', async (request, reply) => {
    const body = parseWith(applyUpdateSchema, request.body);
    const started: ApplyStarted = await answer(() => manager().apply(body, 'manual'));
    return reply.code(202).send(started);
  });

  api.post('/updates/skip', async (request): Promise<UpdateStatus> => {
    const { version } = parseWith(skipUpdateSchema, request.body);
    return manager().skip(version);
  });

  api.post('/updates/rollback', async (_request, reply) => {
    const started: ApplyStarted = await answer(() => manager().rollback());
    return reply.code(202).send(started);
  });

  api.get('/updates/settings', async (): Promise<UpdateSettings> => settings.updates());

  api.put('/updates/settings', async (request): Promise<UpdateSettings> => {
    const changes = parseWith(updateUpdateSettingsSchema, request.body);
    const next = settings.updateUpdates(changes);
    updates?.settingsChanged();
    return next;
  });
}
