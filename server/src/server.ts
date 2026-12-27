import fastifyStatic from '@fastify/static';
import Fastify, {
  type FastifyHttp2SecureOptions,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Http2SecureServer } from 'node:http2';
import { isIP } from 'node:net';
import { join, relative, sep } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { maskHookToken, watchRequests, type RequestWatchOptions } from './core/diagnostics.js';
import { registerIngestRoutes, sendNotFound, type Ingest } from './ingest/index.js';
import type { TlsFiles } from './security/tls.js';

export interface ServerOptions {
  logger?: FastifyServerOptions['logger'];
  // False makes /health answer 503 not ok.
  isHealthy?: () => boolean;
  ingest?: Ingest;
  // Largest webhook body; the admin API has its own fixed limit.
  ingestBodyLimitBytes?: number;
  // Folder with the built web UI; not served when missing.
  webRoot?: string;
  // Logs slow and stuck requests; false turns it off.
  requestWatch?: RequestWatchOptions | false;
  // Serves HTTPS with HTTP/2, and HTTP/1.1 for older clients, instead of plain HTTP.
  tls?: TlsFiles;
  // True for the address of a reverse proxy whose forwarded headers are believed.
  isTrustedProxy?: (address: string) => boolean;
}

export { maskHookToken };

const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  // Embed previews show images from any https host.
  'content-security-policy':
    "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

// Largest admin API request body.
const ADMIN_BODY_LIMIT = 1024 * 1024;

// Paths that never fall back to the web UI.
const NON_UI_PATH = /^\/(api|hook|health)(\/|\?|$)/;

// Builds the LAN listener app.
export function buildServer({
  logger = false,
  isHealthy = () => true,
  ingest,
  ingestBodyLimitBytes = 1024 * 1024,
  webRoot,
  requestWatch = {},
  tls,
  isTrustedProxy = () => false,
}: ServerOptions = {}): FastifyInstance {
  // HTTP/2 sends every request of a tab over one connection, so the browser's limit of six
  // HTTP/1.1 connections per host cannot hold requests back.
  const options = {
    logger:
      logger && typeof logger === 'object'
        ? {
            ...logger,
            serializers: {
              req: (request: { method: string; url: string; ip?: string }) => ({
                method: request.method,
                url: maskHookToken(request.url),
                remoteAddress: request.ip,
              }),
            },
          }
        : logger,
    bodyLimit: ADMIN_BODY_LIMIT,
    // Only the proxy that connected to the hub is checked: request.ip is then the last entry
    // of X-Forwarded-For, which a proxy that appends the client address, as Caddy
    // does, writes itself.
    trustProxy: (address: string, hop: number) => hop === 0 && isTrustedProxy(address),
    // Live log streams stay open; closing the server ends them.
    forceCloseConnections: true,
  };
  // The routes use only the parts of request and reply that HTTP/1.1 and HTTP/2 share, so
  // the HTTP/2 app is typed as the plain one.
  const secure = (files: TlsFiles) =>
    ({
      ...options,
      http2: true,
      https: { allowHTTP1: true, ...files },
    }) as FastifyHttp2SecureOptions<Http2SecureServer>;
  const app = (tls ? Fastify(secure(tls)) : Fastify(options)) as unknown as FastifyInstance;
  if (tls) closeTlsConnectionsOnClose(app);

  // A trusted proxy must forward the client as a plain IP address; anything else, such as
  // "unknown" or an address with a port, is refused rather than used as a block key.
  app.addHook('onRequest', async (request, reply) => {
    if (!isIP(request.ip)) {
      return reply
        .code(400)
        .send({ error: 'The proxy forwarded a client address that is not an IP address' });
    }
  });

  if (requestWatch) watchRequests(app, { ignore: ['/api/stream'], ...requestWatch });

  app.addHook('onSend', async (_request, reply) => {
    for (const [name, value] of Object.entries(securityHeaders)) {
      if (!reply.hasHeader(name)) reply.header(name, value);
    }
  });

  const serveUi = webRoot !== undefined && existsSync(join(webRoot, 'index.html'));
  if (serveUi) {
    app.register(fastifyStatic, {
      root: webRoot,
      // The build writes .br and .gz copies next to each file that compresses well.
      preCompressed: true,
      setHeaders(reply, path) {
        // Files in assets/ have content hashes in their names; everything else, such as
        // index.html and the icons, is checked again on each load.
        const hashed = relative(webRoot!, path).split(sep)[0] === 'assets';
        reply.header('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }

  // Page URLs such as /log load the web UI, which routes them in the browser.
  app.setNotFoundHandler((request, reply) => {
    if (serveUi && request.method === 'GET' && !NON_UI_PATH.test(request.url)) {
      return reply.sendFile('index.html');
    }
    return sendNotFound(reply);
  });

  // Public liveness check: only ok or not ok, no login.
  app.get(
    '/health',
    {
      logLevel: 'warn',
      schema: {
        response: {
          200: { type: 'object', properties: { status: { const: 'ok' } }, required: ['status'] },
          503: { type: 'object', properties: { status: { const: 'not ok' } }, required: ['status'] },
        },
      },
    },
    async (_request, reply) =>
      isHealthy() ? { status: 'ok' as const } : reply.code(503).send({ status: 'not ok' as const }),
  );

  if (ingest) registerIngestRoutes(app, ingest, { bodyLimit: ingestBodyLimitBytes });

  return app;
}

// Paths the plain HTTP listener serves while the web UI is on HTTPS: webhook senders and
// health checks often refuse a self-signed certificate.
const PLAIN_PATH = /^\/(hook|health)(\/|\?|$)/;
// A host name, IPv4 address, or bracketed IPv6 address, with an optional port.
const HOST_HEADER = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

// A reverse proxy names the client in one of these headers; it serves its own
// HTTPS, and a redirect to this hub's HTTPS port would send its users to an address they
// cannot reach.
const viaProxy = (request: IncomingMessage) =>
  request.headers['x-forwarded-for'] !== undefined || request.headers.forwarded !== undefined;

// Builds the plain HTTP listener that runs next to an HTTPS app: /hook, /health, and requests
// through a proxy go to the app, and every other request is redirected to the same path on
// the HTTPS port. The listener closes with the app; build it before the app starts.
export function buildPlainListener(app: FastifyInstance, httpsPort: number): Server {
  const server = createServer((request, response) => {
    const url = request.url ?? '/';
    if (PLAIN_PATH.test(url) || viaProxy(request)) return app.routing(request, response);
    const host = request.headers.host ?? '';
    if (!url.startsWith('/') || !HOST_HEADER.test(host)) {
      response.writeHead(400).end();
      return;
    }
    const name = host.replace(/:\d+$/, '');
    // 308 keeps the method and body of a request sent to the old address.
    response.writeHead(308, { location: `https://${name}:${httpsPort}${url}`, 'cache-control': 'no-store' });
    response.end();
  });
  app.addHook('onClose', async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return server;
}

// Fastify closes HTTP/2 sessions gracefully, which waits for open live streams, and does not
// close HTTP/1.1 connections on an HTTP/2 server, so either would hold the close forever.
// Every TLS connection is destroyed instead, as forceCloseConnections does over plain HTTP.
function closeTlsConnectionsOnClose(app: FastifyInstance) {
  const sockets = new Set<TLSSocket>();
  let closing = false;
  app.server.on('secureConnection', (socket: TLSSocket) => {
    if (closing) return socket.destroy();
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  app.addHook('preClose', async () => {
    closing = true;
    for (const socket of sockets) socket.destroy();
  });
}
