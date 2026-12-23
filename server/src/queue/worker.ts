export interface WorkerOptions {
  // Sends the next queued delivery; resolves false when nothing is queued.
  deliverNext(): Promise<boolean>;
  // False while the bot is offline; deliveries then wait in the queue.
  isReady(): boolean;
  // How long to wait when idle or offline before checking again.
  idleMs?: number;
  // Deliveries sent at the same time.
  lanes?: number;
  onError?(error: unknown): void;
}

export interface Worker {
  start(): void;
  // Ends the wait early, for example after an enqueue.
  wake(): void;
  // Resolves once the current delivery has finished.
  stop(): Promise<void>;
}

// Works through the queue with a few loops side by side, so one slow channel does not hold
// up the others.
export function createWorker({
  deliverNext,
  isReady,
  idleMs = 1000,
  lanes = 1,
  onError,
}: WorkerOptions): Worker {
  let running = false;
  let loops: Promise<void>[] = [];
  const sleepers = new Set<() => void>();
  const wakeAll = () => {
    for (const wake of [...sleepers]) wake();
  };

  const idle = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, idleMs);
      function done() {
        clearTimeout(timer);
        sleepers.delete(done);
        resolve();
      }
      sleepers.add(done);
    });

  async function run() {
    while (running) {
      let sent = false;
      if (isReady()) {
        try {
          sent = await deliverNext();
        } catch (error) {
          onError?.(error);
        }
      }
      if (!sent && running) await idle();
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      loops = Array.from({ length: lanes }, () => run());
    },
    wake: wakeAll,
    async stop() {
      running = false;
      wakeAll();
      await Promise.all(loops);
    },
  };
}
