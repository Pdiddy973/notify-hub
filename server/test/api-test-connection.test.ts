import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminClient, createTestHub, type TestHub } from './support/hub.js';

const url = '/api/sources/plex/test-connection';
const KEY = 'radarr-key-123';

describe('connection test of a source', () => {
  let hub: TestHub;
  let api: Awaited<ReturnType<typeof adminClient>>;
  let server: Server;
  let address: string;
  let asked: string[];
  let status: number;
  let answer: string;

  beforeEach(async () => {
    asked = [];
    status = 200;
    answer = JSON.stringify({ appName: 'Radarr', version: '6.0.4.1' });
    server = createServer((request, response) => {
      const key = String(request.headers['x-api-key']);
      asked.push(`${request.url} ${key}`);
      response.writeHead(key === KEY ? status : 401, status === 302 ? { location: '/login' } : {});
      response.end(answer);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    hub = createTestHub({ captureLogs: true });
    api = await adminClient(hub);
    await api('POST', '/api/sources', { id: 'plex', name: 'Plex', type: 'plex' });
  });
  afterEach(async () => {
    server.closeAllConnections();
    server.close();
    await hub.close();
  });

  const approve = () =>
    api('PUT', '/api/adapters/plex/permissions', { approved: ['fetch:{radarrUrl}', 'fetch:{sonarrUrl}'] });
  const save = (options: object) => api('PATCH', '/api/sources/plex', { options });
  const run = async (options: object = {}, option = 'radarrKey') => {
    const response = await api('POST', url, { option, options });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(KEY);
    return response.json<{ ok: boolean; message: string }>();
  };

  it('offers a test on both API keys', async () => {
    const { options } = (await api('GET', '/api/sources/plex')).json();
    expect(options.filter((option: object) => 'test' in option)).toMatchObject([
      { name: 'radarrKey', test: { name: 'Radarr', urlOption: 'radarrUrl' } },
      { name: 'sonarrKey', test: { name: 'Sonarr', urlOption: 'sonarrUrl' } },
    ]);
  });

  it('connects with the saved address and key', async () => {
    await approve();
    await save({ radarrUrl: `${address}/radarr/`, radarrKey: KEY });
    expect(await run()).toEqual({ ok: true, message: 'Connected to Radarr 6.0.4.1.' });
    expect(asked).toEqual([`/radarr/api/v3/system/status ${KEY}`]);
  });

  it('tests values that are not saved, and saves and logs nothing', async () => {
    await approve();
    answer = JSON.stringify({ appName: 'Sonarr', version: '4.0.0' });
    expect(await run({ sonarrUrl: address, sonarrKey: KEY }, 'sonarrKey')).toMatchObject({ ok: true });
    expect(hub.db.getSource('plex')!.config).toEqual({});
    expect(hub.logs.join('')).not.toContain(KEY);
  });

  it('sends nothing until the address is approved', async () => {
    expect(await run({ radarrUrl: address, radarrKey: KEY })).toEqual({
      ok: false,
      message: 'Approve fetch:{radarrUrl} for Plex on the Adapters page first.',
    });
    expect(asked).toEqual([]);
  });

  it('does not send a saved key to another host', async () => {
    await approve();
    await save({ radarrUrl: 'http://10.0.0.5:7878', radarrKey: KEY });
    expect(await run({ radarrUrl: address })).toMatchObject({
      ok: false,
      message: expect.stringContaining('Enter the Radarr API key first'),
    });
    expect(asked).toEqual([]);
    expect(hub.db.getSource('plex')!.config).toMatchObject({ radarrKey: KEY });
  });

  it('says what is wrong', async () => {
    await approve();
    const both = { radarrUrl: address, radarrKey: KEY };
    const message = async (options: object = both) => {
      const result = await run(options);
      expect(result.ok).toBe(false);
      return result.message;
    };
    expect(await message({})).toContain('Enter the Radarr URL');
    expect(await message({ ...both, radarrKey: 'wrong' })).toBe('Radarr refused the API key.');
    // A header cannot hold this key, and the error of fetch would repeat it.
    expect(await message({ ...both, radarrKey: `${KEY}\u2026` })).toContain('Check the address and the key');
    answer = JSON.stringify({ appName: 'Sonarr', version: '4.0.0' });
    expect(await message()).toContain('it is not Radarr');
    for (answer of ['<html>', 'null', '[]']) expect(await message()).toContain('it is not Radarr');
    status = 302;
    expect(await message()).toContain('redirects');
    status = 404;
    expect(await message()).toContain('URL base');
    status = 500;
    expect(await message()).toContain('status 500');
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    expect(await message()).toContain('refused');
  });

  it('needs a session and an option that has a test', async () => {
    const open = await hub.app.inject({ method: 'POST', url, payload: { option: 'radarrKey' } });
    expect(open.statusCode).toBe(401);
    for (const option of ['radarrUrl', 'nope', 'constructor']) {
      expect((await api('POST', url, { option })).statusCode).toBe(400);
    }
  });
});
