export const healthCheckNames = [
  'database',
  'discord',
  'channels',
  'queue',
  'processing',
  'adapters',
] as const;
export type HealthCheckName = (typeof healthCheckNames)[number];

// pending: not run yet. skipped: cannot be tested now, such as channels while the bot is
// offline. unsteady: failed once; it is failing when the next run fails too.
export type HealthCheckStatus = 'pending' | 'ok' | 'skipped' | 'unsteady' | 'failing';

export interface HealthCheckInfo {
  name: HealthCheckName;
  label: string;
  status: HealthCheckStatus;
  // What is wrong, or why the check was skipped.
  detail?: string;
  // Start of the failure.
  since?: string;
  checkedAt?: string;
}

export interface HealthInfo {
  checks: HealthCheckInfo[];
}
