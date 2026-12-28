import type { FastifyReply, FastifyRequest } from 'fastify';
import type { MessageEvents, StatusEvents } from '../core/events.js';
import type { ChannelInfo } from '@notify-hub/shared';
import type { Database } from '../db/index.js';
import { summarizeMessages } from './messages.js';

export interface StreamOptions {
  db: Database;
  // Saved webhooks as channels, for the names of destinations.
  webhooks?(): ChannelInfo[];
  events: MessageEvents;
  // Named events such as updates.progress, sent as they happen.
  status?: StatusEvents;
  // Interval of the comment line that keeps idle proxies from closing the stream.
  keepAliveMs: number;
  // Checked before every write; the stream ends once the session is gone.
  isLoggedIn(): boolean;
  // Changes within this window are sent together, one event per message.
  batchMs?: number;
  // Called once when the stream has stopped.
  onStop?(): void;
}

// Server-sent events: one `message` event with the log row whenever a message changes,
// plus named status events such as `updates.progress`. Returns a function that stops it.
export function openMessageStream(
  request: FastifyRequest,
  reply: FastifyReply,
  { db, webhooks, events, status, keepAliveMs, isLoggedIn, batchMs = 50, onStop }: StreamOptions,
): () => void {
  reply.hijack();
  const out = reply.raw;
  // No Connection header: HTTP/2 does not allow one, and HTTP/1.1 keeps the connection open anyway.
  out.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
  });
  out.write(': connected\n\n');

  const pending = new Set<number>();
  let timer: NodeJS.Timeout | undefined;

  // The session and the rows come from the database; when it fails, the stream waits for the next try.
  const attempt = (run: () => void) => {
    try {
      run();
    } catch (err) {
      request.log.error({ err }, 'Sending a live update failed');
    }
  };

  const send = (text: string) =>
    attempt(() => {
      if (isLoggedIn()) {
        out.write(text);
        return;
      }
      stop();
      out.end();
    });

  const flush = () => {
    timer = undefined;
    // Kept when reading fails, so the rows are sent with the next change.
    const summaries = summarizeMessages(db, db.getMessageRows([...pending]), webhooks?.());
    pending.clear();
    if (summaries.length === 0) return;
    send(
      summaries
        .map((summary) => `event: message\nid: ${summary.id}\ndata: ${JSON.stringify(summary)}\n\n`)
        .join(''),
    );
  };

  const stopListening = events.onChange((messageId) => {
    pending.add(messageId);
    timer ??= setTimeout(() => attempt(flush), batchMs);
  });
  const stopStatus = status?.onEvent((event, data) => {
    send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  });
  const keepAlive = setInterval(() => send(': keep-alive\n\n'), keepAliveMs);

  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    stopListening();
    stopStatus?.();
    clearInterval(keepAlive);
    if (timer) clearTimeout(timer);
    onStop?.();
  }
  request.raw.on('close', stop);
  return stop;
}
