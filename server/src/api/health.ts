import type { HealthInfo } from '@notify-hub/shared';
import type { FastifyInstance } from 'fastify';
import type { HealthMonitor } from '../core/health.js';

export function registerHealthRoutes(api: FastifyInstance, { health }: { health: HealthMonitor }) {
  api.get('/health', async (): Promise<HealthInfo> => health.status());

  // Runs every check now.
  api.post('/health/run', async (): Promise<HealthInfo> => health.run());
}
