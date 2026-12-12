import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { mongo } from 'mongoose';
import type {
  IndexStore,
  IndexReport,
  Target,
} from '../../application/index-store.port';
import type { IndexConfig, IndexStatus } from '../../domain/index-config';
import type { WorkerConfig } from '../../bootstrap/config';
import { IndexMapper } from './index-persistence.entity';

export class MongoIndexStore implements IndexStore {
  private readonly logger = new Logger(MongoIndexStore.name);
  private currentOpDenied = false;
  private creating = false;
  private closing = false;
  private readonly owner = randomUUID();
  readonly configsCollection: mongo.Collection;
  private readonly leases: mongo.Collection<mongo.Document & { _id: string }>;
  constructor(
    private readonly client: mongo.MongoClient,
    private readonly defaultDb: string,
    private readonly config: WorkerConfig,
    private readonly buildClient: mongo.MongoClient = client,
  ) {
    const db = client.db(config.configDb ?? defaultDb);
    this.configsCollection = db.collection('index_configs');
    this.leases = db.collection('index_leases');
  }
  async acquire(): Promise<boolean> {
    const lease = await this.leases.findOneAndUpdate(
      { _id: 'reconcile', $expr: { $lte: ['$until', '$$NOW'] } },
      [
        {
          $set: {
            owner: this.owner,
            until: { $add: ['$$NOW', this.config.leaseMs] },
          },
        },
      ],
      { returnDocument: 'after', writeConcern: { w: 'majority' } },
    );
    if (lease) return true;
    try {
      await this.leases.insertOne(
        { _id: 'reconcile', owner: this.owner, until: new Date(0) },
        { writeConcern: { w: 'majority' } },
      );
      return this.acquire();
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return false;
      throw error;
    }
  }
  async renew(): Promise<boolean> {
    const result = await this.leases.updateOne(
      {
        _id: 'reconcile',
        owner: this.owner,
        $expr: { $gt: ['$until', '$$NOW'] },
      },
      [{ $set: { until: { $add: ['$$NOW', this.config.leaseMs] } } }],
      { writeConcern: { w: 'majority' } },
    );
    return result.matchedCount === 1;
  }
  async release(): Promise<void> {
    await this.leases.updateOne(
      { _id: 'reconcile', owner: this.owner },
      { $set: { until: new Date(0) } },
    );
  }
  async configs(): Promise<IndexConfig[]> {
    return (await this.configsCollection.find().toArray()).map(
      IndexMapper.config,
    );
  }
  async targets(configs: IndexConfig[]): Promise<Target[]> {
    const targets = new Map<string, Target>();
    await this.leases.updateOne(
      { _id: 'reconcile', owner: this.owner },
      {
        $addToSet: {
          databases: {
            $each: [this.defaultDb, ...configs.map((config) => config.db)],
          },
        },
      },
    );
    const lease = await this.leases.findOne({
      _id: 'reconcile',
      owner: this.owner,
    });
    for (const db of new Set([
      this.defaultDb,
      ...((lease?.databases ?? []) as string[]),
      ...configs
        .map((config) => config.db)
        .filter(
          (db) =>
            typeof db === 'string' && db.length > 0 && !/[/\\."$ \0]/.test(db),
        ),
    ])) {
      for (const collection of await this.client
        .db(db)
        .listCollections({}, { nameOnly: false })
        .toArray()) {
        if (
          collection.type !== 'collection' ||
          collection.name.startsWith('system.')
        )
          continue;
        targets.set(`${db}\0${collection.name}`, {
          db,
          collection: collection.name,
        });
      }
    }
    for (const config of configs) {
      if (
        typeof config.db !== 'string' ||
        typeof config.collection !== 'string'
      )
        continue;
      targets.set(`${config.db}\0${config.collection}`, {
        db: config.db,
        collection: config.collection,
      });
    }
    return [...targets.values()];
  }
  async indexes(target: Target) {
    try {
      const collection = this.client
        .db(target.db)
        .collection(target.collection);
      const indexes = await collection.listIndexes().toArray();
      const options = await collection.options();
      return indexes.map((index) => ({
        ...IndexMapper.index(index),
        collectionCollation: options.collation,
      }));
    } catch (error) {
      if ((error as { code?: number }).code === 26) return [];
      throw error;
    }
  }
  async usage(target: Target): Promise<unknown[]> {
    return this.client
      .db(target.db)
      .collection(target.collection)
      .aggregate([{ $indexStats: {} }])
      .toArray();
  }
  private filter(config: IndexConfig): mongo.Filter<mongo.Document> {
    return {
      _id: config.id as mongo.ObjectId,
      ...Object.fromEntries(
        Object.entries(IndexMapper.definition(config)).map(([key, value]) => [
          key,
          { $eq: value },
        ]),
      ),
      ...(config.options && Object.keys(config.options).length
        ? {}
        : { options: { $in: [{}, null] } }),
    };
  }
  async current(config: IndexConfig): Promise<boolean> {
    return !!(await this.configsCollection.findOne(this.filter(config)));
  }
  async status(
    config: IndexConfig,
    status: IndexStatus,
    error?: string,
  ): Promise<void> {
    await this.configsCollection.updateOne(
      {
        ...this.filter(config),
        $or: [
          { status: { $ne: status } },
          { lastError: { $ne: error ?? null } },
        ],
      },
      {
        $set: {
          status,
          lastError: error ?? null,
          appliedAt: status === 'ready' ? new Date() : null,
        },
      },
    );
  }
  async create(config: IndexConfig): Promise<void> {
    this.creating = true;
    try {
      await this.buildClient
        .db(config.db)
        .collection(config.collection)
        .createIndex(config.keys, {
          ...Object.fromEntries(
            Object.entries(config.options).filter(([, value]) => value != null),
          ),
          name: config.name,
          ...(this.config.buildTimeoutMs > 0
            ? { maxTimeMS: this.config.buildTimeoutMs }
            : {}),
        });
    } finally {
      this.creating = false;
      if (this.closing && this.buildClient !== this.client)
        await this.buildClient.close();
    }
  }
  async activeBuilds(target?: Target & { name: string }): Promise<boolean> {
    if (this.currentOpDenied) return false;
    try {
      const operations = await this.client
        .db('admin')
        .aggregate(
          [
            { $currentOp: { allUsers: true, idleConnections: false } },
            {
              $match: {
                ...(target
                  ? {
                      ns: `${target.db}.${target.collection}`,
                      'command.indexes.name': target.name,
                    }
                  : {}),
                $or: [
                  { 'command.createIndexes': { $exists: true } },
                  { msg: { $regex: 'index[ _-]?build', $options: 'i' } },
                ],
              },
            },
            { $limit: 1 },
          ],
          { maxTimeMS: 3000 },
        )
        .toArray();
      return operations.length > 0;
    } catch (error) {
      if ((error as { code?: number }).code !== 13) throw error;
      this.currentOpDenied = true;
      this.logger.warn(
        '$currentOp requires the cluster inprog privilege; falling back to lease-only serialization and listIndexes readiness',
      );
      return false;
    }
  }
  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    if (!this.creating && this.buildClient !== this.client)
      await this.buildClient.close();
  }
  async report(report: IndexReport): Promise<void> {
    await this.client
      .db(this.config.configDb ?? this.defaultDb)
      .collection('index_reports')
      .insertOne({ ...report });
  }
}
