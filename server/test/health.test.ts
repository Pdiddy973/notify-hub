import { describe, expect, it } from 'vitest';
import { generateToken } from '../src/security/index.js';
import { buildServer, maskHookToken } from '../src/server.js';

describe('health', () => {
  it('answers GET /health with ok and no login', async () => {
    const app = buildServer();
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('answers 503 not ok when a check fails', async () => {
    const app = buildServer({ isHealthy: () => false });
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'not ok' });
    await app.close();
  });

  it('returns 404 for unknown routes', async () => {
    const app = buildServer();
    const response = await app.inject({ method: 'GET', url: '/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Not Found' });
    await app.close();
  });
});

describe('maskHookToken', () => {
  it('hides the token segment of hook URLs only', () => {
    expect(maskHookToken('/hook/sonarr/abc123')).toBe('/hook/sonarr/[redacted]');
    expect(maskHookToken('/hook/sonarr/abc123?x=1')).toBe('/hook/sonarr/[redacted]?x=1');
    expect(maskHookToken('/hook/sonarr')).toBe('/hook/sonarr');
    expect(maskHookToken('/health')).toBe('/health');
  });

  it('hides the token when the path has a mistake in it', () => {
    const token = generateToken();
    for (const url of [
      `//hook/sonarr/${token}`,
      `/hook//sonarr//${token}`,
      `/hub/hook/sonarr/${token}`,
      `/Hook/sonarr/${token}/`,
      `/hooks/sonarr/${token}`,
      `/hook/${token}`,
      `/hook/sonarr%2F${token}`,
      `/hook/sonarr?token=${token}`,
    ]) {
      expect(maskHookToken(url), url).not.toContain(token);
    }
    expect(maskHookToken('//hook/sonarr/short')).toBe('//hook/sonarr/[redacted]');
  });
});
