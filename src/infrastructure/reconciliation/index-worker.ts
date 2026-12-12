import { Logger } from '@nestjs/common';
import type { mongo } from 'mongoose';
import type { IndexReconciler } from '../../application/index-reconciler';
import type { WorkerConfig } from '../../bootstrap/config';

export class IndexWorker {
  private readonly logger = new Logger(IndexWorker.name);
  private closed = false;
  private timer?: ReturnType<typeof setInterval>;
  private stream?: mongo.ChangeStream;
  private watching?: Promise<void>;
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly collection: mongo.Collection,
    private readonly reconciler: IndexReconciler,
    private readonly config: WorkerConfig,
  ) {}
  async onApplicationBootstrap(): Promise<void> {
    this.watching = this.watch();
    this.timer = setInterval(() => {
      void this.enqueue();
    }, this.config.intervalMs);
    this.timer.unref();
    await this.enqueue();
  }
  private enqueue(): Promise<void> {
    this.queue = this.queue
      .then(async () => {
        if (!this.closed) await this.reconciler.reconcile();
      })
      .catch((error) => {
        this.logger.error(
          `Index reconciliation failed: ${(error as Error).message}`,
        );
      });
    return this.queue;
  }
  private async watch(): Promise<void> {
    let failures = 0;
    while (!this.closed) {
      try {
        this.stream = this.collection.watch([], { maxAwaitTimeMS: 500 });
        // Establish the cursor before reconciling, closing the startup/restart gap.
        await this.stream.tryNext();
        failures = 0;
        await this.enqueue();
        for await (const change of this.stream) {
          if (change.operationType === 'update') {
            const fields = [
              ...Object.keys(change.updateDescription.updatedFields ?? {}),
              ...(change.updateDescription.removedFields ?? []),
              ...(change.updateDescription.truncatedArrays ?? []).map(
                (item) => item.field,
              ),
            ];
            if (
              change.updateDescription.updatedFields?.status !== 'pending' &&
              fields.every((field) =>
                ['status', 'lastError', 'appliedAt'].includes(field),
              )
            )
              continue;
          }
          await this.enqueue();
        }
      } catch (error) {
        if (!this.closed)
          this.logger.warn(
            `Index change stream restarting: ${(error as Error).message}`,
          );
      } finally {
        await this.stream?.close().catch(() => undefined);
      }
      if (!this.closed)
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.min(10000, 250 * 2 ** Math.min(failures++, 6)),
          ),
        );
    }
  }
  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    void this.stream
      ?.close()
      .catch((error) =>
        this.logger.warn(
          `Index change stream close failed: ${(error as Error).message}`,
        ),
      );
    await this.reconciler.shutdown(this.config.shutdownDrainMs);
  }
}
