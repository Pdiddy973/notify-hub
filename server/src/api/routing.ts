import {
  createRouteSchema,
  DRAFT_ROUTE_ID,
  reorderRoutesSchema,
  routeParamsSchema,
  routePreviewSchema,
  sourceParamsSchema,
  sourceRoutesSchema,
  updateRouteSchema,
  webhookIdOf,
  withEventSeverity,
  type RouteInfo,
  type RoutePreview,
} from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import { createMuteCheck, placeSourceRules, route } from '../core/router.js';
import type { SettingsStore } from '../core/settings.js';
import type { Database, NewRoute, Route } from '../db/index.js';
import { ApiProblem, fieldProblem, parseWith } from './errors.js';

export interface RoutingRouteDeps {
  db: Database;
  settings: SettingsStore;
}

export function registerRoutingRoutes(api: FastifyInstance, { db, settings }: RoutingRouteDeps) {
  const routeId = (params: unknown) => parseWith(routeParamsSchema, params).id;

  // Checks a rule as it will be saved; drop rules keep no channel or mentions.
  const checked = <T extends NewRoute>(rule: T, existing?: Route): T => {
    const merged = { ...existing, ...rule };
    if (merged.sourceId && !db.getSource(merged.sourceId)) {
      throw fieldProblem('sourceId', 'There is no source with this id');
    }
    if (merged.action === 'drop') return { ...rule, channelId: null, mentions: [] };
    if (!merged.channelId) throw fieldProblem('channelId', 'Pick the channel to send to');
    const webhookId = webhookIdOf(merged.channelId);
    if (webhookId !== undefined && !settings.webhooks().webhooks.some(({ id }) => id === webhookId)) {
      throw fieldProblem('channelId', 'There is no saved webhook with this id');
    }
    return rule;
  };

  api.get('/routes', async (): Promise<RouteInfo[]> => db.listRoutes());

  // New rules are checked after the existing ones.
  api.post('/routes', async (request, reply) => {
    const rule = checked(parseWith(createRouteSchema, request.body));
    return reply.code(201).send(db.insertRoute(rule));
  });

  api.patch('/routes/:id', async (request): Promise<RouteInfo> => {
    const id = routeId(request.params);
    const existing = db.getRoute(id);
    if (!existing) throw new ApiProblem(404, 'Rule not found');
    const changes = checked(parseWith(updateRouteSchema, request.body), existing);
    return db.updateRoute(id, changes)!;
  });

  api.delete('/routes/:id', async (request, reply) => {
    const id = routeId(request.params);
    if (!db.deleteRoute(id)) throw new ApiProblem(404, 'Rule not found');
    db.deleteMutesFor('route', String(id));
    return reply.code(204).send();
  });

  // Takes every rule id in the new order, so a list changed elsewhere is not reordered blindly.
  api.put('/routes/order', async (request): Promise<RouteInfo[]> => {
    const { ids } = parseWith(reorderRoutesSchema, request.body);
    const current = db.listRoutes().map((rule) => rule.id);
    const same = ids.length === current.length && new Set(ids).size === ids.length;
    if (!same || !current.every((id) => ids.includes(id))) {
      throw new ApiProblem(409, 'The rules changed since the page loaded; reload and try again');
    }
    db.reorderRoutes(ids);
    return db.listRoutes();
  });

  // Replaces the rules made only for one source, all or none.
  api.put('/sources/:id/routes', async (request): Promise<RouteInfo[]> => {
    const { id: sourceId } = parseWith(sourceParamsSchema, request.params);
    const { seen, rules } = parseWith(sourceRoutesSchema, request.body);
    if (!db.getSource(sourceId)) throw new ApiProblem(404, 'Source not found');
    const before = db.listRoutes();
    const own = before.filter((rule) => rule.sourceId === sourceId);
    const current = new Set(own.map(({ id }) => id));
    // The schema leaves out the priority, which also changes when rules of other sources do.
    if (!isDeepStrictEqual(seen, sourceRoutesSchema.shape.seen.parse(own))) {
      throw new ApiProblem(409, 'The rules changed since the page loaded; check them and try again');
    }
    const given = rules.flatMap(({ id }) => (id === undefined ? [] : [id]));
    if (new Set(given).size !== given.length || !given.every((id) => current.has(id))) {
      throw fieldProblem('rules', 'A rule is listed twice or belongs to another source');
    }
    if (!rules.every(({ mutesFrom }) => mutesFrom === undefined || current.has(mutesFrom))) {
      throw fieldProblem('rules', 'Mutes can only come from a rule of this source');
    }
    const steps = rules.map(({ id, mutesFrom, ...rule }) => ({
      id,
      mutesFrom,
      rule: { ...checked(rule), sourceId },
    }));
    db.transaction(() => {
      const mutes = db.listActiveMutes(new Date().toISOString()).filter(({ scope }) => scope === 'route');
      const ids = steps.map(({ id, mutesFrom, rule }) => {
        if (id !== undefined) {
          db.updateRoute(id, rule);
          return id;
        }
        const added = db.insertRoute(rule).id;
        for (const { target, scope, until, reason, keepErrors } of mutes) {
          if (target !== String(mutesFrom)) continue;
          db.insertMute({ scope, target: String(added), until, reason, keepErrors });
        }
        return added;
      });
      for (const id of current) {
        if (ids.includes(id)) continue;
        db.deleteRoute(id);
        db.deleteMutesFor('route', String(id));
      }
      db.reorderRoutes(placeSourceRules(before, sourceId, ids));
    });
    return db.listRoutes();
  });

  // Runs a message through the saved rules, or with an unsaved draft rule, and the
  // active mutes, without sending anything.
  api.post('/routes/preview', async (request): Promise<RoutePreview> => {
    const { sourceId, draft, ...message } = parseWith(routePreviewSchema, request.body);
    const source = db.getSource(sourceId);
    if (!source) throw fieldProblem('sourceId', 'There is no source with this id');
    let rules = db.listRoutes();
    let replacedId: number | undefined;
    if (draft) {
      const { id, ...fields } = draft;
      const replaced = id === undefined ? undefined : rules.find((rule) => rule.id === id);
      if (id !== undefined && !replaced) throw fieldProblem('draft.id', 'Rule not found');
      const rule: Route = {
        ...checked(fields),
        id: DRAFT_ROUTE_ID,
        priority: replaced?.priority ?? Math.max(0, ...rules.map((r) => r.priority)) + 1,
      };
      rules = [...rules.filter((r) => r.id !== id), rule];
      replacedId = id;
    }
    const active = createMuteCheck(db.listActiveMutes(new Date().toISOString()));
    // A draft that replaces a saved rule keeps that rule's mutes.
    const mutes = {
      ...active,
      forRoute: (id: number, routed: Parameters<typeof active.forRoute>[1]) =>
        active.forRoute(id === DRAFT_ROUTE_ID && replacedId !== undefined ? replacedId : id, routed),
    };
    return route(
      withEventSeverity(message, source.style),
      sourceId,
      rules,
      settings.hub().fallbackChannelId,
      mutes,
      source.minSeverity,
    );
  });
}
