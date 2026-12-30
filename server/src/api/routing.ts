import {
  createRouteSchema,
  DRAFT_ROUTE_ID,
  everySourceFirst,
  HUB_SOURCE_ID,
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
import { createMuteCheck, placeNewRule, placeSourceRules, route, routeAlert } from '../core/router.js';
import type { SettingsStore } from '../core/settings.js';
import type { Database, NewRoute, Route } from '../db/index.js';
import { ApiProblem, fieldProblem, parseWith } from './errors.js';

export interface RoutingRouteDeps {
  db: Database;
  settings: SettingsStore;
}

export function registerRoutingRoutes(api: FastifyInstance, { db, settings }: RoutingRouteDeps) {
  const routeId = (params: unknown) => parseWith(routeParamsSchema, params).id;

  const exists = (sourceId: string) => sourceId === HUB_SOURCE_ID || db.getSource(sourceId) !== undefined;

  // Checks a rule as it will be saved; drop rules keep no channel or mentions.
  const checked = <T extends NewRoute>(rule: T, existing?: Route): T => {
    const merged = { ...existing, ...rule };
    if (merged.sourceId && !exists(merged.sourceId)) {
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

  // Puts the rules for every source where they are checked.
  const placeEverySource = () => db.reorderRoutes(everySourceFirst(db.listRoutes()).map(({ id }) => id));

  api.get('/routes', async (): Promise<RouteInfo[]> => db.listRoutes());

  // New rules are checked after the existing ones of their kind.
  api.post('/routes', async (request, reply) => {
    const rule = checked(parseWith(createRouteSchema, request.body));
    const id = db.transaction(() => {
      const before = db.listRoutes();
      const added = db.insertRoute(rule);
      db.reorderRoutes(placeNewRule(before, added));
      return added.id;
    });
    return reply.code(201).send(db.getRoute(id));
  });

  api.patch('/routes/:id', async (request): Promise<RouteInfo> => {
    const id = routeId(request.params);
    const existing = db.getRoute(id);
    if (!existing) throw new ApiProblem(404, 'Rule not found');
    const changes = checked(parseWith(updateRouteSchema, request.body), existing);
    db.transaction(() => {
      const saved = db.updateRoute(id, changes)!;
      if (saved.sourceId === null) placeEverySource();
      else if (saved.sourceId !== existing.sourceId) {
        const others = db.listRoutes().filter((rule) => rule.id !== id);
        db.reorderRoutes(placeNewRule(others, saved));
      }
    });
    return db.getRoute(id)!;
  });

  api.delete('/routes/:id', async (request, reply) => {
    const id = routeId(request.params);
    if (!db.deleteRoute(id)) throw new ApiProblem(404, 'Rule not found');
    db.deleteMutesFor('route', String(id));
    return reply.code(204).send();
  });

  // Takes every rule id in the new order, so a list changed elsewhere is not reordered blindly.
  // Rules for every source still go before those of the sources.
  api.put('/routes/order', async (request): Promise<RouteInfo[]> => {
    const { ids } = parseWith(reorderRoutesSchema, request.body);
    const current = db.listRoutes().map((rule) => rule.id);
    const same = ids.length === current.length && new Set(ids).size === ids.length;
    if (!same || !current.every((id) => ids.includes(id))) {
      throw new ApiProblem(409, 'The rules changed since the page loaded; reload and try again');
    }
    db.transaction(() => {
      db.reorderRoutes(ids);
      placeEverySource();
    });
    return db.listRoutes();
  });

  // Replaces the rules made only for one source, or for the hub's own alerts, all or none.
  api.put('/sources/:id/routes', async (request): Promise<RouteInfo[]> => {
    const { id: sourceId } = parseWith(sourceParamsSchema, request.params);
    const { seen, rules } = parseWith(sourceRoutesSchema, request.body);
    if (!exists(sourceId)) throw new ApiProblem(404, 'Source not found');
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
    if (!exists(sourceId)) throw fieldProblem('sourceId', 'There is no source with this id');
    let rules = db.listRoutes();
    let replacedId: number | undefined;
    if (draft) {
      const { id, ...fields } = draft;
      const replaced = id === undefined ? undefined : rules.find((rule) => rule.id === id);
      if (id !== undefined && !replaced) throw fieldProblem('draft.id', 'Rule not found');
      const rule: Route = {
        ...checked(fields),
        id: DRAFT_ROUTE_ID,
        priority: 0,
      };
      const placed = replaced ? rules.map((r) => (r.id === id ? rule : r)) : [...rules, rule];
      const order = !replaced
        ? placeNewRule(rules, rule)
        : (rule.sourceId === null ? everySourceFirst(placed) : placed).map((r) => r.id);
      rules = placed.map((r) => ({ ...r, priority: order.indexOf(r.id) + 1 }));
      replacedId = id;
    }
    const active = createMuteCheck(db.listActiveMutes(new Date().toISOString()));
    // A draft that replaces a saved rule keeps that rule's mutes.
    const mutes = {
      ...active,
      forRoute: (id: number, routed: Parameters<typeof active.forRoute>[1]) =>
        active.forRoute(id === DRAFT_ROUTE_ID && replacedId !== undefined ? replacedId : id, routed),
    };
    const { alertChannelId, fallbackChannelId } = settings.hub();
    if (!source) {
      const updateChannelId = settings.updates().notifyChannelId;
      return routeAlert(message, rules, { alertChannelId, updateChannelId }, mutes);
    }
    return route(
      withEventSeverity(message, source.style),
      sourceId,
      rules,
      fallbackChannelId,
      mutes,
      source.minSeverity,
    );
  });
}
