import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

// Writes a cleaned, checked copy of the live database to `target`.
export type DatabaseTask = { type: 'backup'; source: string; target: string };

// Runs in its own thread with its own connection, so the main thread keeps serving
// requests. better-sqlite3 is loaded from the server package.
const workerSource = `
const { workerData, parentPort } = process.getBuiltinModule('node:worker_threads');
const { createRequire } = process.getBuiltinModule('node:module');
const Database = createRequire(workerData.requireFrom)('better-sqlite3');
const task = workerData.task;

function backup() {
  const live = new Database(task.source, { readonly: true, fileMustExist: true });
  try {
    live.pragma('busy_timeout = 10000');
    live.prepare('VACUUM INTO ?').run(task.target);
  } finally {
    live.close();
  }
  const copy = new Database(task.target, { fileMustExist: true });
  try {
    copy.pragma('journal_mode = DELETE');
    copy.pragma('secure_delete = ON');
    copy.exec('DELETE FROM sessions');
    const check = copy.pragma('integrity_check', { simple: true });
    if (check !== 'ok') throw new Error('The copy failed its integrity check: ' + check);
  } finally {
    copy.close();
  }
}

try {
  backup();
  parentPort.postMessage({ ok: true });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
`;

const requireFrom = fileURLToPath(import.meta.url);

// Runs one database task in a worker thread; rejects with the task's error.
export function runDatabaseTask(task: DatabaseTask): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerSource, { eval: true, workerData: { task, requireFrom } });
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    worker.once('message', (reply: { ok: boolean; error?: string }) =>
      settle(reply.ok ? undefined : new Error(reply.error ?? 'The database task failed')),
    );
    worker.once('error', (error) => settle(error));
    worker.once('exit', (code) => settle(new Error(`The database worker stopped with code ${code}`)));
  });
}
