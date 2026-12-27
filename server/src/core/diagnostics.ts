import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { Worker } from 'node:worker_threads';
import { maskTokenShaped } from '../security/index.js';

// Everything after the source id of a webhook path, also behind a prefix or repeated slashes.
const HOOK_PATH = /((?:^|\/)hook\/+[^/?#]+\/+)[^?#]+/i;

// Hides webhook tokens in logged URLs, also when the URL is misspelled.
export function maskHookToken(url: string): string {
  return maskTokenShaped(url.replace(HOOK_PATH, '$1[redacted]'));
}

export interface StallWatchOptions {
  log: Pick<FastifyBaseLogger, 'warn'>;
  // How often the main thread checks in.
  intervalMs?: number;
  // A late check-in by more than this is logged once the thread runs again.
  blockedMs?: number;
  // The watchdog thread logs when the main thread has not checked in for this long.
  frozenMs?: number;
  // False skips the watchdog thread.
  watchdog?: boolean;
  // Replaces the watchdog thread's code; tests use it.
  watchdogCode?: string;
  // Kills the process after the main thread has been frozen this long; off when unset.
  killAfterMs?: number;
}

export interface StallWatch {
  // Turns off killAfterMs; freezes are still logged.
  stopKilling(): void;
  stop(): Promise<void>;
}

// Runs in its own thread and writes straight to stderr, so it still logs while the
// main thread is frozen and cannot.
const watchdogSource = `
const { workerData, parentPort } = process.getBuiltinModule('node:worker_threads');
const { writeSync } = process.getBuiltinModule('node:fs');
const beat = new Float64Array(workerData.buffer);
// Shared by both threads, and not moved by a change of the system clock.
const uptimeMs = () => Number(process.hrtime.bigint()) / 1e6;
let reported = false;
setInterval(() => {
  const silentMs = uptimeMs() - beat[0];
  if (silentMs < workerData.frozenMs) { reported = false; return; }
  if (reported) return;
  reported = true;
  const line = { level: 50, time: Date.now(), pid: process.pid, silentMs: Math.round(silentMs),
    msg: 'The server is frozen: the main thread has not run for ' + Math.round(silentMs / 1000) + ' s' };
  writeSync(2, JSON.stringify(line) + '\\n');
}, Math.min(1000, workerData.frozenMs));
if (workerData.killAfterMs) {
  const killer = setInterval(() => {
    const silentMs = uptimeMs() - beat[0];
    if (silentMs < workerData.killAfterMs) return;
    const line = { level: 60, time: Date.now(), pid: process.pid, silentMs: Math.round(silentMs),
      msg: 'The server stayed frozen while confirming an update; stopping it so the launcher counts a failed start' };
    writeSync(2, JSON.stringify(line) + '\\n');
    process.kill(process.pid, 'SIGKILL');
  }, 1000);
  parentPort.on('message', (message) => {
    if (message === 'stop-killing') clearInterval(killer);
  });
  parentPort.unref();
}
`;

// Milliseconds on a clock that both threads share and that a time sync cannot move.
const uptimeMs = () => Number(process.hrtime.bigint()) / 1e6;

// Logs when the main thread is blocked, which makes every page and webhook hang.
export function startStallWatch({
  log,
  intervalMs = 500,
  blockedMs = 1000,
  frozenMs = 10_000,
  watchdog = true,
  watchdogCode = watchdogSource,
  killAfterMs,
}: StallWatchOptions): StallWatch {
  const buffer = new SharedArrayBuffer(8);
  const beat = new Float64Array(buffer);
  beat[0] = uptimeMs();
  let last = performance.now();

  const timer = setInterval(() => {
    const now = performance.now();
    const lateMs = now - last - intervalMs;
    last = now;
    beat[0] = uptimeMs();
    if (lateMs > blockedMs) {
      log.warn({ blockedMs: Math.round(lateMs) }, 'The server was blocked and did not answer requests');
    }
  }, intervalMs);
  timer.unref();

  const thread = watchdog
    ? new Worker(watchdogCode, { eval: true, workerData: { buffer, frozenMs, killAfterMs } })
    : undefined;
  thread?.unref();
  // A failing watchdog only turns itself off; without a listener its error would end the process.
  thread?.on('error', (err) => log.warn({ err }, 'The freeze watchdog stopped'));

  return {
    stopKilling() {
      thread?.postMessage('stop-killing');
    },
    async stop() {
      clearInterval(timer);
      await thread?.terminate();
    },
  };
}

export interface RequestWatchOptions {
  // A finished request slower than this is logged.
  slowMs?: number;
  // A request still running after this long is logged once, before it finishes.
  stuckMs?: number;
  // How often running requests are checked.
  checkMs?: number;
  // Long-lived routes, such as the live log stream, that are never reported.
  ignore?: string[];
}

// The route pattern, such as /api/sources/:id, or the masked path when no route matched.
const routeOf = (request: FastifyRequest) =>
  request.routeOptions.url ?? maskHookToken(request.url.split('?')[0]!);

// Logs slow requests when they finish and stuck ones while they still run.
export function watchRequests(
  app: FastifyInstance,
  { slowMs = 2000, stuckMs = 10_000, checkMs = 5000, ignore = [] }: RequestWatchOptions = {},
): void {
  const active = new Map<string, { request: FastifyRequest; started: number; reported: boolean }>();
  const skipped = new Set(ignore);

  app.addHook('onRequest', async (request) => {
    if (skipped.has(routeOf(request))) return;
    active.set(request.id, { request, started: performance.now(), reported: false });
  });
  const finish = (request: FastifyRequest) => active.delete(request.id);
  app.addHook('onRequestAbort', async (request) => {
    if (active.get(request.id)?.reported) {
      request.log.warn({ method: request.method, route: routeOf(request) }, 'Stuck request was abandoned');
    }
    finish(request);
  });
  app.addHook('onResponse', async (request, reply) => {
    const entry = active.get(request.id);
    finish(request);
    if (!entry) return;
    const ms = reply.elapsedTime;
    if (ms < slowMs && !entry.reported) return;
    request.log.warn(
      { method: request.method, route: routeOf(request), statusCode: reply.statusCode, ms: Math.round(ms) },
      'Slow request',
    );
  });

  const timer = setInterval(() => {
    const now = performance.now();
    for (const entry of active.values()) {
      const ms = now - entry.started;
      if (entry.reported || ms < stuckMs) continue;
      entry.reported = true;
      entry.request.log.warn(
        { method: entry.request.method, route: routeOf(entry.request), ms: Math.round(ms) },
        'Request is still running',
      );
    }
  }, checkMs);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
}
