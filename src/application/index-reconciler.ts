import { createHash } from 'node:crypto';
import {
  decide,
  extraIndexes,
  retryable,
  validateConfig,
} from '../domain/index-config';
import type { IndexConfig } from '../domain/index-config';
import type { IndexReport, IndexStore } from './index-store.port';

function permanentPrefix(config: IndexConfig): string {
  const definition = JSON.stringify([
    config.db,
    config.collection,
    config.name,
    config.keys,
    config.options,
  ]);
  return `Permanent [${createHash('sha256').update(definition).digest('hex')}]:`;
}

export class IndexReconciler {
  private running?: Promise<void>;
  private stopping = false;
  private detached = false;
  private stopHeartbeat?: () => void;
  constructor(
    private readonly store: IndexStore,
    private readonly delay = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
    private readonly leaseMs = 120000,
  ) {}
  reconcile(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  async shutdown(drainMs: number): Promise<void> {
    this.stopping = true;
    if (!this.running) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drained = false;
    try {
      await Promise.race([
        this.running
          .catch(() => undefined)
          .then(() => {
            drained = true;
          }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, drainMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (!drained) {
        this.detached = true;
        this.stopHeartbeat?.();
      }
    }
  }
  private async run(): Promise<void> {
    if (!(await this.store.acquire())) return;
    const report: IndexReport = {
      startedAt: new Date(),
      missing: [],
      extra: [],
      conflicting: [],
      failed: [],
      present: [],
      usage: [],
    };
    let leaseLost = false;
    let renewal: Promise<void> | undefined;
    const guard = (): Promise<void> => {
      if (leaseLost || this.detached)
        return Promise.reject(new Error('Index reconciliation lease lost'));
      renewal ??= this.store
        .renew()
        .then((owned) => {
          if (!owned) throw new Error('Index reconciliation lease lost');
        })
        .catch((error) => {
          leaseLost = true;
          throw error;
        })
        .finally(() => {
          renewal = undefined;
        });
      return renewal;
    };
    const heartbeat = setInterval(
      () => {
        void guard().catch(() => undefined);
      },
      Math.max(1, Math.floor(this.leaseMs / 3)),
    );
    heartbeat.unref();
    this.stopHeartbeat = () => clearInterval(heartbeat);
    try {
      const all: IndexConfig[] = [];
      for (const config of await this.store.configs()) {
        try {
          validateConfig(config);
          all.push(config);
        } catch (error) {
          if (!config.enabled) continue;
          const message = (error as Error).message;
          await this.store.status(config, 'failed', message);
          report.failed.push({ name: config.name, error: message });
        }
      }
      for (const target of await this.store.targets(all)) {
        if (this.stopping) return;
        await guard();
        let indexes = await this.store.indexes(target);
        const configs = all.filter(
          (config) =>
            config.enabled &&
            config.db === target.db &&
            config.collection === target.collection,
        );
        report.extra.push(
          ...extraIndexes(configs, indexes).map((index) => ({
            ...target,
            ...index,
          })),
        );
        for (const config of configs) {
          if (this.stopping) return;
          await guard();
          if (!(await this.store.current(config))) continue;
          const decision = decide(config, indexes);
          if (decision.status === 'conflict') {
            const message = `Index ${config.name} already exists with different keys or options; manual resolution required`;
            await this.store.status(config, 'conflict', message);
            report.conflicting.push({
              ...target,
              name: config.name,
              error: message,
            });
          } else if (decision.status === 'ready') {
            const building = await this.store.activeBuilds({
              ...target,
              name: decision.actualName ?? config.name,
            });
            await guard();
            if (this.stopping) return;
            if (building) {
              await this.store.status(config, 'building');
              continue;
            }
            await this.store.status(config, 'ready');
            report.present.push({
              ...target,
              name: config.name,
              actualName: decision.actualName,
            });
          } else {
            report.missing.push({ ...target, name: config.name });
            // A permanent failure stays failed until a human edits its definition.
            if (
              config.status === 'failed' &&
              config.lastError?.startsWith(permanentPrefix(config))
            ) {
              report.failed.push({
                ...target,
                name: config.name,
                error: config.lastError,
              });
              continue;
            }
            await this.build(config, report, guard);
            indexes = await this.store.indexes(target);
          }
        }
        try {
          report.usage.push(
            ...(await this.store.usage(target)).map((usage) => ({
              ...target,
              usage,
            })),
          );
        } catch (error) {
          report.failed.push({
            ...target,
            error: `$indexStats: ${(error as Error).message}`,
          });
        }
      }
      await guard();
    } catch (error) {
      report.failed.push({
        error: `Reconciliation: ${(error as Error).message}`,
      });
      throw error;
    } finally {
      clearInterval(heartbeat);
      if (!this.detached) {
        await renewal?.catch(() => undefined);
        report.finishedAt = new Date();
        try {
          await this.store.report(report);
        } finally {
          await this.store.release();
        }
      }
    }
  }
  private async build(
    config: IndexConfig,
    report: IndexReport,
    guard: () => Promise<void>,
  ): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (this.stopping) return;
      await guard();
      while (await this.store.activeBuilds()) {
        if (this.stopping) return;
        await this.delay(
          Math.max(1, Math.min(1000, Math.floor(this.leaseMs / 3))),
        );
        await guard();
      }
      if (this.stopping) return;
      await guard();
      if (!(await this.store.current(config))) return;
      await this.store.status(config, 'building');
      await guard();
      if (this.stopping) return;
      try {
        await this.store.create(config);
      } catch (error) {
        await guard();
        const transient = retryable(error);
        if (transient && attempt < 3) {
          await this.delay(1000 * 2 ** (attempt - 1));
          continue;
        }
        const message = `${transient ? 'Retry attempts exhausted:' : permanentPrefix(config)} ${(error as Error).message}`;
        await this.store.status(config, 'failed', message);
        report.failed.push({
          db: config.db,
          collection: config.collection,
          name: config.name,
          error: message,
          attempts: attempt,
        });
        return;
      }
      await guard();
      await this.store.status(config, 'ready');
      return;
    }
  }
}
