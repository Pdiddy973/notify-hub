// Thrown when an operation could not get the maintenance lock in time.
export class MaintenanceBusy extends Error {
  constructor(
    readonly operation: string,
    readonly holder: string | undefined,
  ) {
    super(
      holder
        ? `Another operation is running (${holder}); try again when it has finished`
        : 'Another operation is running; try again when it has finished',
    );
  }
}

export interface MaintenanceLock {
  // Runs the operation once every earlier one has finished. With waitMs, gives up with
  // MaintenanceBusy if the lock is not free by then.
  run<T>(operation: string, fn: () => Promise<T> | T, options?: { waitMs?: number }): Promise<T>;
  // The operation holding the lock, if any.
  current(): string | undefined;
}

// One lock for every operation that touches releases or the database file: backups,
// compaction, restore, apply, roll back, and pruning. Operations run one at a time.
export function createMaintenanceLock(): MaintenanceLock {
  let tail: Promise<unknown> = Promise.resolve();
  let holder: string | undefined;

  return {
    current: () => holder,
    run(operation, fn, { waitMs } = {}) {
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const previous = tail;

      const job = previous.then(async () => {
        if (timer) clearTimeout(timer);
        if (timedOut) throw new MaintenanceBusy(operation, undefined);
        holder = operation;
        try {
          return await fn();
        } finally {
          holder = undefined;
        }
      });
      tail = job.catch(() => {});

      if (waitMs === undefined) return job;
      const gaveUp = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new MaintenanceBusy(operation, holder));
        }, waitMs);
        timer.unref?.();
      });
      // The queued job still settles; it only throws once it is reached after giving up.
      job.catch(() => {});
      return Promise.race([job, gaveUp]);
    },
  };
}
