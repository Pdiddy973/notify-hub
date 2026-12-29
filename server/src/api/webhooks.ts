import {
  createWebhookSchema,
  updateWebhookSchema,
  webhookDestination,
  webhookParamsSchema,
  type WebhookInfo,
} from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import type { SettingsStore, StoredWebhook } from '../core/settings.js';
import type { Database } from '../db/index.js';
import type { WebhookPoster } from '../discord/index.js';
import { ApiProblem, fieldProblem, parseWith } from './errors.js';

export interface WebhookRouteDeps {
  db: Database;
  settings: SettingsStore;
  poster: WebhookPoster;
}

const MAX_WEBHOOKS = 50;

// Saved Discord webhooks that rules can send to besides the bot's channels. URLs hold the
// webhook's token, so no answer contains one.
export function registerWebhookRoutes(api: FastifyInstance, { db, settings, poster }: WebhookRouteDeps) {
  const rulesUsing = (id: number) => {
    const destination = webhookDestination(id);
    return db
      .listRoutes()
      .filter((route) => route.channelId === destination)
      .map((route) => route.name || `Rule ${route.id}`);
  };
  const info = ({ id, name }: StoredWebhook): WebhookInfo => ({
    id,
    name,
    destination: webhookDestination(id),
    usedBy: rulesUsing(id),
  });
  const find = (params: unknown) => {
    const { id } = parseWith(webhookParamsSchema, params);
    const stored = settings.webhooks();
    const webhook = stored.webhooks.find((item) => item.id === id);
    if (!webhook) throw new ApiProblem(404, 'Webhook not found');
    return { stored, webhook };
  };
  const nameTaken = (name: string, except?: number) =>
    settings
      .webhooks()
      .webhooks.some((item) => item.id !== except && item.name.toLowerCase() === name.toLowerCase());

  api.get('/webhooks', async (_request, reply): Promise<WebhookInfo[]> => {
    reply.header('Cache-Control', 'no-store');
    return settings.webhooks().webhooks.map(info);
  });

  api.post('/webhooks', async (request, reply) => {
    const { name, url } = parseWith(createWebhookSchema, request.body);
    const stored = settings.webhooks();
    if (stored.webhooks.length >= MAX_WEBHOOKS) {
      throw new ApiProblem(400, `A hub keeps at most ${MAX_WEBHOOKS} webhooks`);
    }
    if (nameTaken(name)) throw fieldProblem('name', 'Another webhook has this name');
    const webhook = { id: stored.nextId, name, url };
    settings.setWebhooks({ nextId: stored.nextId + 1, webhooks: [...stored.webhooks, webhook] });
    request.log.info({ webhookId: webhook.id }, 'Webhook added');
    return reply.code(201).header('Cache-Control', 'no-store').send(info(webhook));
  });

  api.patch('/webhooks/:id', async (request, reply): Promise<WebhookInfo> => {
    const { stored, webhook } = find(request.params);
    const changes = parseWith(updateWebhookSchema, request.body);
    if (changes.name && nameTaken(changes.name, webhook.id)) {
      throw fieldProblem('name', 'Another webhook has this name');
    }
    const next = { ...webhook, ...changes };
    settings.setWebhooks({
      ...stored,
      webhooks: stored.webhooks.map((item) => (item.id === webhook.id ? next : item)),
    });
    reply.header('Cache-Control', 'no-store');
    return info(next);
  });

  // A webhook that rules send to stays until they send elsewhere.
  api.delete('/webhooks/:id', async (request, reply) => {
    const { stored, webhook } = find(request.params);
    const used = rulesUsing(webhook.id);
    if (used.length) {
      throw new ApiProblem(409, `Rules send to this webhook: ${used.join(', ')}. Change them first.`);
    }
    settings.setWebhooks({ ...stored, webhooks: stored.webhooks.filter((item) => item.id !== webhook.id) });
    request.log.info({ webhookId: webhook.id }, 'Webhook removed');
    return reply.code(204).send();
  });

  api.post('/webhooks/:id/test', async (request, reply) => {
    const { webhook } = find(request.params);
    try {
      await poster.post(webhook.url, {
        title: 'Test message from Notify Hub',
        description: `Rules that send to the webhook "${webhook.name}" post here.`,
        color: 0x5865f2,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw new ApiProblem(502, error instanceof Error ? error.message : 'The test message was not posted');
    }
    return reply.code(204).send();
  });
}
