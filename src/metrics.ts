import { meter } from '@lib-infrastructure/observability';
import { MongoIndexStore } from './infrastructure/persistence/mongo-index.store';

export class IndexMetrics {
  private readonly gauge = meter('w-index-generator').createObservableGauge('pm_index_configs');
  private lastQuery = 0;
  private rows: { _id: string | null; count: number }[] = [];
  private readonly collect = async (result: { observe(value: number, attributes: Record<string, string>): void }) => {
    if (Date.now() - this.lastQuery >= 30_000) {
      this.lastQuery = Date.now();
      try {
        this.rows = await this.store.configsCollection.aggregate<{ _id: string | null; count: number }>([
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ], { hint: 'index_configs_status', maxTimeMS: 2000 }).toArray();
      } catch { this.rows = []; }
    }
    for (const row of this.rows) result.observe(row.count, { status: row._id ?? 'unknown' });
  };
  constructor(private readonly store: MongoIndexStore) { this.gauge.addCallback(this.collect); }
  onModuleDestroy() { this.gauge.removeCallback(this.collect); }
}
