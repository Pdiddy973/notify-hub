export const historyActions = ['update', 'rollback', 'restore', 'compact', 'skip'] as const;
export type HistoryAction = (typeof historyActions)[number];

export const historyStatuses = ['running', 'ok', 'failed', 'rolled-back', 'skipped', 'cancelled'] as const;
export type HistoryStatus = (typeof historyStatuses)[number];

export type HistoryTrigger = 'manual' | 'scheduled' | 'launcher';

// One row of the update and maintenance history.
export interface HistoryEntry {
  id: number;
  action: HistoryAction;
  status: HistoryStatus;
  startedAt: string;
  finishedAt?: string;
  // The version running when the entry was made.
  version: string;
  trigger?: HistoryTrigger;
  fromVersion?: string;
  toVersion?: string;
  backup?: string;
  // One line describing the outcome.
  result?: string;
  error?: string;
}
