export interface WorkerConfig {
  configDb?: string;
  intervalMs: number;
  leaseMs: number;
  buildTimeoutMs: number;
  shutdownDrainMs: number;
}
export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
): WorkerConfig {
  const intervalMs = Number(env.INDEX_RECONCILE_INTERVAL ?? 3600000);
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1 ||
    intervalMs > 2147483647
  )
    throw new Error('INDEX_RECONCILE_INTERVAL must be positive milliseconds');
  const configDb = env.INDEX_CONFIG_DB?.trim();
  if (configDb && /[/\\."$ \0]/.test(configDb))
    throw new Error('Invalid INDEX_CONFIG_DB');
  const buildTimeoutMs = Number(env.INDEX_BUILD_TIMEOUT_MS ?? 0);
  if (!Number.isSafeInteger(buildTimeoutMs) || buildTimeoutMs < 0)
    throw new Error('INDEX_BUILD_TIMEOUT_MS must be non-negative milliseconds');
  const shutdownDrainMs = Number(env.INDEX_SHUTDOWN_DRAIN_MS ?? 10000);
  if (
    !Number.isSafeInteger(shutdownDrainMs) ||
    shutdownDrainMs < 0 ||
    shutdownDrainMs > 2147483647
  )
    throw new Error(
      'INDEX_SHUTDOWN_DRAIN_MS must be non-negative milliseconds',
    );
  return {
    configDb,
    intervalMs,
    leaseMs: 120000,
    buildTimeoutMs,
    shutdownDrainMs,
  };
}
