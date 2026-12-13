import 'reflect-metadata';
import { mongo } from 'mongoose';
import { createServer } from 'node:net';
import { NestFactory } from '@nestjs/core';
import {
  acquireTestInfra,
  type TestInfraScope,
} from '@lib-infrastructure/jest-preset/test-infra';
import { MongoIndexStore } from '../src/infrastructure/persistence/mongo-index.store';
import { IndexReconciler } from '../src/application/index-reconciler';
import { IndexWorker } from '../src/infrastructure/reconciliation/index-worker';
import { IndexMetrics } from '../src/metrics';
import { resolveConfig } from '../src/bootstrap/config';
import { AppModule } from '../src/app.module';
import {
  getDatabaseConnectionToken,
  type DatabaseConnection,
} from '@lib-infrastructure/database';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error('Index worker condition timed out');
}
describe('index worker with real MongoDB replica set', () => {
  let infra: TestInfraScope;
  let client: mongo.MongoClient;
  let db: mongo.Db;
  let store: MongoIndexStore;
  let reconciler: IndexReconciler;
  let worker: IndexWorker | undefined;
  const config = { ...resolveConfig({}), intervalMs: 3600000 };
  const document = (overrides: Record<string, unknown> = {}) => ({
    db: db.databaseName,
    collection: 'rows',
    name: 'by_x',
    keys: { x: 1 },
    options: {},
    enabled: true,
    ...overrides,
  });
  beforeAll(async () => {
    infra = await acquireTestInfra({
      project: 'w-index-generator',
      suite: 'integration',
      services: ['mongo'],
    });
    client = await new mongo.MongoClient(infra.mongo!.uri).connect();
    db = client.db(infra.mongo!.dbName);
  }, 180000);
  beforeEach(async () => {
    await db.dropDatabase();
    await db.createCollection('rows');
    store = new MongoIndexStore(client, db.databaseName, config);
    reconciler = new IndexReconciler(store);
  });
  afterEach(async () => {
    await worker?.onModuleDestroy();
    worker = undefined;
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await client?.close();
    await infra?.cleanup();
  });

  it('uses the status index for the metrics aggregation', async () => {
    const collection = store.configsCollection;
    await collection.createIndex({ status: 1 }, { name: 'index_configs_status' });
    await collection.insertMany([
      document({ status: 'ready' }),
      document({ status: 'ready' }),
      document({ status: 'pending' }),
      document(),
    ]);
    const aggregate = jest.spyOn(collection, 'aggregate');
    const metrics = new IndexMetrics(store);
    const observe = jest.fn();
    try {
      await (metrics as unknown as { collect(result: { observe: typeof observe }): Promise<void> }).collect({ observe });
      expect(observe).toHaveBeenCalledWith(2, { status: 'ready' });
      expect(observe).toHaveBeenCalledWith(1, { status: 'pending' });
      expect(observe).toHaveBeenCalledWith(1, { status: 'unknown' });
      const [pipeline, options] = aggregate.mock.calls[0];
      const explain = await collection.aggregate(pipeline, options).explain('executionStats');
      const plan = JSON.stringify(explain);
      expect(plan).toContain('index_configs_status');
      expect(plan).toContain('IXSCAN');
      expect(plan).not.toContain('COLLSCAN');
    } finally {
      metrics.onModuleDestroy();
    }
  });
  it('creates an inserted config without restart, preserves human fields, and detects edited-key conflicts', async () => {
    worker = new IndexWorker(store.configsCollection, reconciler, config);
    await worker.onApplicationBootstrap();
    const input = document();
    const { insertedId } = await db
      .collection('index_configs')
      .insertOne(input);
    await until(
      async () =>
        (await db.collection('index_configs').findOne({ _id: insertedId }))
          ?.status === 'ready',
    );
    expect(
      await db.collection('index_configs').findOne({ _id: insertedId }),
    ).toMatchObject(input);
    expect(
      (await db.collection('rows').listIndexes().toArray()).find(
        (index) => index.name === 'by_x',
      )?.key,
    ).toEqual({ x: 1 });
    await db
      .collection('index_configs')
      .updateOne({ _id: insertedId }, { $set: { keys: { x: -1 } } });
    await until(
      async () =>
        (await db.collection('index_configs').findOne({ _id: insertedId }))
          ?.status === 'conflict',
    );
    expect(
      (await db.collection('rows').listIndexes().toArray()).find(
        (index) => index.name === 'by_x',
      )?.key,
    ).toEqual({ x: 1 });
    await until(
      async () =>
        !!(await db
          .collection('index_reports')
          .findOne({ 'conflicting.name': 'by_x' })),
    );
    const count = await db.collection('index_reports').countDocuments();
    await delay(800);
    expect(await db.collection('index_reports').countDocuments()).toBe(count);
  });
  it('reports extra indexes and usage without dropping them, including disabled configs', async () => {
    await db.collection('rows').createIndex({ extra: 1 }, { name: 'extra' });
    await db
      .collection('index_configs')
      .insertOne(
        document({ name: 'extra', keys: { extra: 1 }, enabled: false }),
      );
    await reconciler.reconcile();
    expect(
      await db
        .collection('index_reports')
        .findOne({ 'extra.name': 'extra', 'usage.usage.name': 'extra' }),
    ).not.toBeNull();
    expect(
      (await db.collection('rows').listIndexes().toArray()).map(
        (index) => index.name,
      ),
    ).toContain('extra');
  });
  it('recognizes an equivalent index under another name', async () => {
    await db
      .collection('rows')
      .createIndex({ x: 1 }, { name: 'already_present' });
    await db.collection('index_configs').insertOne(document());
    const create = jest.spyOn(store, 'create');
    await reconciler.reconcile();
    expect(create).not.toHaveBeenCalled();
    expect(
      await db.collection('index_configs').findOne({ status: 'ready' }),
    ).not.toBeNull();
    expect(
      await db
        .collection('index_reports')
        .findOne({ 'present.actualName': 'already_present' }),
    ).not.toBeNull();
  });
  it('fails unique builds on duplicate data once and retries after a definition edit', async () => {
    await db.collection('rows').insertMany([{ x: 1 }, { x: 1 }]);
    await db
      .collection('index_configs')
      .insertOne(document({ options: { unique: true } }));
    const create = jest.spyOn(store, 'create');
    await reconciler.reconcile();
    await reconciler.reconcile();
    expect(create).toHaveBeenCalledTimes(1);
    expect(
      await db.collection('index_configs').findOne({ status: 'failed' }),
    ).toMatchObject({ lastError: expect.stringContaining('E11000') });
    await db
      .collection('index_configs')
      .updateOne({}, { $set: { options: {} } });
    await reconciler.reconcile();
    expect(create).toHaveBeenCalledTimes(2);
    expect(
      await db.collection('index_configs').findOne({ status: 'ready' }),
    ).not.toBeNull();
  });
  it('allows only one competing instance to create an index', async () => {
    await db.collection('index_configs').insertOne(document());
    const second = new MongoIndexStore(client, db.databaseName, config);
    const firstCreate = jest.spyOn(store, 'create');
    const secondCreate = jest.spyOn(second, 'create');
    await Promise.all([
      reconciler.reconcile(),
      new IndexReconciler(second).reconcile(),
    ]);
    expect(firstCreate.mock.calls.length + secondCreate.mock.calls.length).toBe(
      1,
    );
    expect(
      await db.collection('index_configs').findOne({ status: 'ready' }),
    ).not.toBeNull();
  });
  it('reclaims an expired lease but never an active lease', async () => {
    expect(await store.acquire()).toBe(true);
    const second = new MongoIndexStore(client, db.databaseName, config);
    expect(await second.acquire()).toBe(false);
    await db
      .collection('index_leases')
      .updateOne({ _id: 'reconcile' as any }, { $set: { until: new Date(0) } });
    expect(await second.acquire()).toBe(true);
    expect(await store.renew()).toBe(false);
    await second.release();
  });

  it('waits for a prior server build after lease takeover before starting another', async () => {
    const short = { ...config, leaseMs: 300 };
    const first = new MongoIndexStore(client, db.databaseName, short);
    const second = new MongoIndexStore(client, db.databaseName, short);
    await first.configsCollection.insertOne(document());
    let serverBuildActive = false;
    let finish!: () => void;
    let entered!: () => void;
    const enteredBuild = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const create = first.create.bind(first);
    jest.spyOn(first, 'create').mockImplementation(async (definition) => {
      serverBuildActive = true;
      entered();
      try {
        await paused;
        await create(definition);
      } finally {
        serverBuildActive = false;
      }
    });
    const currentOp = jest
      .spyOn(second, 'activeBuilds')
      .mockImplementation(async () => serverBuildActive);
    const secondCreate = second.create.bind(second);
    const nextBuild = jest
      .spyOn(second, 'create')
      .mockImplementation(async (definition) => {
        expect(serverBuildActive).toBe(false);
        await secondCreate(definition);
      });
    const firstRun = new IndexReconciler(first, undefined, short.leaseMs)
      .reconcile()
      .catch((error) => error);
    let secondRun: Promise<void> | undefined;
    try {
      await enteredBuild;
      jest.spyOn(first, 'renew').mockResolvedValue(false);
      await delay(450);
      secondRun = new IndexReconciler(
        second,
        undefined,
        short.leaseMs,
      ).reconcile();
      await until(async () => currentOp.mock.calls.length > 0);
      await delay(400);
      expect(nextBuild).not.toHaveBeenCalled();
      finish();
      expect((await firstRun).message).toContain('lease lost');
      await secondRun;
      expect(nextBuild).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await firstRun;
      await secondRun;
    }
  });

  it('bounds stuck-build shutdown and stops renewing without releasing the live lease', async () => {
    const short = { ...config, leaseMs: 300, shutdownDrainMs: 50 };
    const current = new MongoIndexStore(client, db.databaseName, short);
    const apply = new IndexReconciler(current, undefined, short.leaseMs);
    await current.configsCollection.insertOne(document());
    let finish!: () => void;
    let entered!: () => void;
    const enteredBuild = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const original = current.create.bind(current);
    jest.spyOn(current, 'create').mockImplementation(async (definition) => {
      entered();
      await paused;
      await original(definition);
    });
    const renewal = jest.spyOn(current, 'renew');
    const release = jest.spyOn(current, 'release');
    const closing = new IndexWorker(current.configsCollection, apply, short);
    const run = closing.onApplicationBootstrap();
    try {
      await enteredBuild;
      const start = Date.now();
      await closing.onModuleDestroy();
      expect(Date.now() - start).toBeLessThan(250);
      const renewals = renewal.mock.calls.length;
      await delay(400);
      expect(renewal).toHaveBeenCalledTimes(renewals);
      expect(release).not.toHaveBeenCalled();
      finish();
      await run;
      expect(release).not.toHaveBeenCalled();
    } finally {
      finish();
      await run;
    }
  });

  it('preserves an explicit simple collation over a non-simple collection default', async () => {
    await db.createCollection('simple_override', {
      collation: { locale: 'en', strength: 2 },
    });
    await store.configsCollection.insertOne(
      document({
        collection: 'simple_override',
        keys: { title: 1 },
        options: { unique: true, collation: { locale: 'simple' } },
      }),
    );
    await reconciler.reconcile();
    await reconciler.reconcile();
    expect(
      await store.configsCollection.findOne({ status: 'ready' }),
    ).not.toBeNull();
    const actual = (
      await db.collection('simple_override').listIndexes().toArray()
    ).find((index) => index.name === 'by_x');
    expect(actual?.collation).toBeUndefined();
    await db
      .collection('simple_override')
      .insertMany([{ title: 'Alpha' }, { title: 'alpha' }]);
  });

  it.each([
    { collation: null },
    { expireAfterSeconds: null },
    { partialFilterExpression: null },
    {
      unique: false,
      partialFilterExpression: {},
      expireAfterSeconds: null,
      collation: null,
    },
  ])(
    'creates a missing index with supported null defaults %j',
    async (options) => {
      await store.configsCollection.insertOne(document({ options }));
      await reconciler.reconcile();
      await reconciler.reconcile();
      expect(
        await store.configsCollection.findOne({ status: 'ready' }),
      ).toMatchObject({ options });
      expect(
        (await db.collection('rows').listIndexes().toArray()).find(
          (index) => index.name === 'by_x',
        ),
      ).toBeDefined();
    },
  );

  it.each(['by_x', 'alias_config'])(
    'keeps a listed index building until its actual server build finishes for %s',
    async (name) => {
      await db.collection('rows').createIndex({ x: 1 }, { name: 'by_x' });
      await store.configsCollection.insertOne(document({ name }));
      let building = true;
      const discovery = jest
        .spyOn(store, 'activeBuilds')
        .mockImplementation(
          async (target) =>
            building &&
            target?.db === db.databaseName &&
            target.collection === 'rows' &&
            target.name === 'by_x',
        );
      const create = jest.spyOn(store, 'create');
      await reconciler.reconcile();
      expect(await store.configsCollection.findOne({ name })).toMatchObject({
        status: 'building',
        appliedAt: null,
      });
      expect(discovery).toHaveBeenCalledWith({
        db: db.databaseName,
        collection: 'rows',
        name: 'by_x',
      });
      expect(create).not.toHaveBeenCalled();
      building = false;
      await reconciler.reconcile();
      expect(await store.configsCollection.findOne({ name })).toMatchObject({
        status: 'ready',
      });
    },
  );

  it('re-evaluates a surviving build that fails and creates its now-missing index normally', async () => {
    await db.collection('rows').createIndex({ x: 1 }, { name: 'by_x' });
    await store.configsCollection.insertOne(document());
    let building = true;
    jest
      .spyOn(store, 'activeBuilds')
      .mockImplementation(
        async (target) => building && target?.name === 'by_x',
      );
    const create = jest.spyOn(store, 'create');
    await reconciler.reconcile();
    expect(
      await store.configsCollection.findOne({ status: 'building' }),
    ).not.toBeNull();
    // Simulate MongoDB removing an unfinished index after its build fails.
    await db.collection('rows').dropIndex('by_x');
    building = false;
    await reconciler.reconcile();
    expect(create).toHaveBeenCalledTimes(1);
    expect(
      await store.configsCollection.findOne({ status: 'ready' }),
    ).not.toBeNull();
  });

  it('conflicts on different BSON Date partial predicates without changing the real index', async () => {
    const before = new Date('2020-01-01');
    const after = new Date('2025-01-01');
    await db
      .collection('rows')
      .createIndex(
        { at: 1 },
        { name: 'by_x', partialFilterExpression: { at: { $gte: before } } },
      );
    await store.configsCollection.insertOne(
      document({
        keys: { at: 1 },
        options: { partialFilterExpression: { at: { $gte: after } } },
      }),
    );
    await reconciler.reconcile();
    expect(
      await store.configsCollection.findOne({ status: 'conflict' }),
    ).not.toBeNull();
    expect(
      (await db.collection('rows').listIndexes().toArray()).find(
        (index) => index.name === 'by_x',
      )?.partialFilterExpression,
    ).toEqual({ at: { $gte: before } });
  });

  it('compares text weights and languages against implied defaults and explicit config', async () => {
    const options = {
      weights: { title: 10 },
      default_language: 'none',
      language_override: 'lang',
    };
    await db
      .collection('rows')
      .createIndex({ title: 'text' }, { name: 'by_x', ...options });
    await store.configsCollection.insertOne(
      document({ keys: { title: 'text' } }),
    );
    await reconciler.reconcile();
    expect(
      await store.configsCollection.findOne({ status: 'conflict' }),
    ).not.toBeNull();
    await store.configsCollection.updateOne({}, { $set: { options } });
    await reconciler.reconcile();
    expect(
      await store.configsCollection.findOne({ status: 'ready' }),
    ).not.toBeNull();
  });

  it('renews the lease independently while a build outlasts its lease period', async () => {
    const shortLease = { ...config, leaseMs: 600 };
    const first = new MongoIndexStore(client, db.databaseName, shortLease);
    const second = new MongoIndexStore(client, db.databaseName, shortLease);
    await first.configsCollection.insertOne(document());
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const create = first.create.bind(first);
    jest.spyOn(first, 'create').mockImplementation(async (definition) => {
      entered();
      await paused;
      await create(definition);
    });
    const renew = jest.spyOn(first, 'renew');
    const run = new IndexReconciler(
      first,
      undefined,
      shortLease.leaseMs,
    ).reconcile();
    try {
      await started;
      const start = Date.now();
      for (let attempt = 0; attempt < 3; attempt++) {
        await delay(350);
        expect(await second.acquire()).toBe(false);
      }
      expect(Date.now() - start).toBeGreaterThan(shortLease.leaseMs);
      expect(renew.mock.calls.length).toBeGreaterThanOrEqual(6);
    } finally {
      finish();
      await run;
    }
    expect(
      await first.configsCollection.findOne({ status: 'ready' }),
    ).not.toBeNull();
    expect(await second.acquire()).toBe(true);
    await second.release();
  });

  it('retries an unchanged permanent failure when a human resets status to pending', async () => {
    await db.collection('rows').insertMany([{ x: 1 }, { x: 1 }]);
    const create = jest.spyOn(store, 'create');
    worker = new IndexWorker(store.configsCollection, reconciler, config);
    await worker.onApplicationBootstrap();
    const input = document({ options: { unique: true } });
    const { insertedId } = await store.configsCollection.insertOne(input);
    await until(
      async () =>
        !!(await store.configsCollection.findOne({
          _id: insertedId,
          status: 'failed',
        })),
    );
    await reconciler.reconcile();
    expect(create).toHaveBeenCalledTimes(1);
    await db.collection('rows').deleteOne({ x: 1 });
    await store.configsCollection.updateOne(
      { _id: insertedId },
      { $set: { status: 'pending' } },
    );
    await until(
      async () =>
        !!(await store.configsCollection.findOne({
          _id: insertedId,
          status: 'ready',
        })),
    );
    expect(create).toHaveBeenCalledTimes(2);
    expect(
      await store.configsCollection.findOne({ _id: insertedId }),
    ).toMatchObject(input);
  });

  it.each([0, 21600000])(
    'passes the requested build timeout %i to MongoDB',
    async (timeout) => {
      const builder = new mongo.MongoClient(infra.mongo!.uri, {
        monitorCommands: true,
        socketTimeoutMS: 0,
      });
      const commands: mongo.CommandStartedEvent[] = [];
      builder.on('commandStarted', (event) => {
        if (event.commandName === 'createIndexes') commands.push(event);
      });
      const custom = new MongoIndexStore(
        client,
        db.databaseName,
        { ...config, buildTimeoutMs: timeout },
        builder,
      );
      try {
        await custom.configsCollection.insertOne(document());
        await new IndexReconciler(custom).reconcile();
        expect(commands).toHaveLength(1);
        if (timeout === 0)
          expect(commands[0].command).not.toHaveProperty('maxTimeMS');
        else expect(commands[0].command.maxTimeMS).toBe(timeout);
        expect(builder.options.socketTimeoutMS).toBe(0);
      } finally {
        await custom.onModuleDestroy();
      }
    },
  );
  it('does not overwrite a human edit made while building', async () => {
    await db.collection('index_configs').insertOne(document());
    const create = store.create.bind(store);
    jest.spyOn(store, 'create').mockImplementation(async (definition) => {
      await db
        .collection('index_configs')
        .updateOne({}, { $set: { keys: { y: 1 }, enabled: false } });
      await create(definition);
    });
    await reconciler.reconcile();
    expect(await db.collection('index_configs').findOne()).toMatchObject({
      keys: { y: 1 },
      enabled: false,
      status: 'building',
    });
  });
  it('restarts a closed change stream and performs a full reconcile', async () => {
    worker = new IndexWorker(store.configsCollection, reconciler, config);
    await worker.onApplicationBootstrap();
    const watch = jest.spyOn(store.configsCollection, 'watch');
    await (worker as any).stream.close();
    await until(async () => watch.mock.calls.length > 0);
    await db.collection('index_configs').insertOne(document());
    await until(
      async () =>
        !!(await db.collection('index_configs').findOne({ status: 'ready' })),
    );
  });
  it('periodically detects an index created outside the worker', async () => {
    worker = new IndexWorker(store.configsCollection, reconciler, {
      ...config,
      intervalMs: 200,
    });
    await worker.onApplicationBootstrap();
    await db
      .collection('rows')
      .createIndex({ external: 1 }, { name: 'external' });
    await until(
      async () =>
        !!(await db
          .collection('index_reports')
          .findOne({ 'extra.name': 'external' })),
    );
  });

  it('reconciles replacement, disable, and delete events without dropping real indexes', async () => {
    worker = new IndexWorker(store.configsCollection, reconciler, config);
    await worker.onApplicationBootstrap();
    const { insertedId } = await db
      .collection('index_configs')
      .insertOne(document());
    await until(
      async () =>
        !!(await db.collection('index_configs').findOne({ status: 'ready' })),
    );
    await db
      .collection('index_configs')
      .replaceOne(
        { _id: insertedId },
        document({ name: 'by_y', keys: { y: 1 } }),
      );
    await until(
      async () =>
        !!(await db
          .collection('index_configs')
          .findOne({ name: 'by_y', status: 'ready' })),
    );
    await db
      .collection('index_configs')
      .updateOne({ _id: insertedId }, { $set: { enabled: false } });
    await until(
      async () =>
        !!(await db
          .collection('index_reports')
          .findOne({ 'extra.name': 'by_y' })),
    );
    const count = await db.collection('index_reports').countDocuments();
    await db.collection('index_configs').deleteOne({ _id: insertedId });
    await until(
      async () =>
        (await db.collection('index_reports').countDocuments()) > count,
    );
    expect(
      (await db.collection('rows').listIndexes().toArray()).map(
        (index) => index.name,
      ),
    ).toEqual(expect.arrayContaining(['by_x', 'by_y']));
  });

  it('supports TTL, sparse, partial, unique, and expanded collation definitions', async () => {
    await db.collection('index_configs').insertMany([
      document({
        name: 'ttl',
        keys: { expiresAt: 1 },
        options: { expireAfterSeconds: 0 },
      }),
      document({
        name: 'sparse',
        keys: { optional: 1 },
        options: { sparse: true, unique: true },
      }),
      document({
        name: 'partial',
        keys: { included: 1 },
        options: { partialFilterExpression: { included: { $exists: true } } },
      }),
      document({
        name: 'collated',
        keys: { title: 1 },
        options: { collation: { locale: 'en', strength: 2 } },
      }),
    ]);
    await reconciler.reconcile();
    await reconciler.reconcile();
    expect(
      await db.collection('index_configs').countDocuments({ status: 'ready' }),
    ).toBe(4);
    expect(
      (await db.collection('rows').listIndexes().toArray()).find(
        (index) => index.name === 'ttl',
      )?.expireAfterSeconds,
    ).toBe(0);
  });

  it('marks malformed config input failed without aborting valid configs', async () => {
    await db
      .collection('index_configs')
      .insertMany([document({ name: 'invalid', keys: {} }), document()]);
    await reconciler.reconcile();
    expect(
      await db.collection('index_configs').findOne({ name: 'invalid' }),
    ).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('non-empty'),
    });
    expect(
      await db.collection('index_configs').findOne({ name: 'by_x' }),
    ).toMatchObject({ status: 'ready' });
  });

  it('recognizes MongoDB text index key normalization on subsequent runs', async () => {
    await db.collection('index_configs').insertOne(
      document({
        name: 'text_search',
        keys: { tenant: 1, title: 'text', body: 'text' },
      }),
    );
    await reconciler.reconcile();
    await reconciler.reconcile();
    expect(
      await db.collection('index_configs').findOne({ name: 'text_search' }),
    ).toMatchObject({ status: 'ready' });
  });

  it('uses the collection default collation when the config omits one', async () => {
    await db.createCollection('collated_rows', {
      collation: { locale: 'en', strength: 2 },
    });
    await db
      .collection('index_configs')
      .insertOne(document({ collection: 'collated_rows' }));
    await reconciler.reconcile();
    await reconciler.reconcile();
    expect(
      await db
        .collection('index_configs')
        .findOne({ collection: 'collated_rows' }),
    ).toMatchObject({ status: 'ready' });
    await db
      .collection('index_configs')
      .updateOne({}, { $set: { options: { collation: { locale: 'en' } } } });
    await reconciler.reconcile();
    expect(
      await db
        .collection('index_configs')
        .findOne({ collection: 'collated_rows' }),
    ).toMatchObject({ status: 'conflict' });
  });

  it('isolates configuration and reports in INDEX_CONFIG_DB', async () => {
    const configDb = infra.mongo!.databaseName('config');
    const separate = new MongoIndexStore(client, db.databaseName, {
      ...config,
      configDb,
    });
    await separate.configsCollection.insertOne(document());
    await new IndexReconciler(separate).reconcile();
    expect(
      await separate.configsCollection.findOne({ status: 'ready' }),
    ).not.toBeNull();
    expect(
      await client.db(configDb).collection('index_reports').countDocuments(),
    ).toBe(1);
    expect(await db.collection('index_reports').countDocuments()).toBe(0);
  });

  it('keeps reporting extras after the last config for another database is deleted', async () => {
    const targetDb = infra.mongo!.databaseName('other_target');
    const { insertedId } = await store.configsCollection.insertOne(
      document({ db: targetDb }),
    );
    await reconciler.reconcile();
    await store.configsCollection.deleteOne({ _id: insertedId });
    await reconciler.reconcile();
    expect(
      await db
        .collection('index_reports')
        .findOne({ extra: { $elemMatch: { db: targetDb, name: 'by_x' } } }),
    ).not.toBeNull();
    expect(
      (
        await client.db(targetDb).collection('rows').listIndexes().toArray()
      ).map((index) => index.name),
    ).toContain('by_x');
  });

  it('boots the Nest worker and exposes database health without an API server', async () => {
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const previous = {
      MONGODB_URI: process.env.MONGODB_URI,
      HEALTH_PORT: process.env.HEALTH_PORT,
      INDEX_CONFIG_DB: process.env.INDEX_CONFIG_DB,
    };
    process.env.MONGODB_URI = infra.mongo!.uri;
    process.env.HEALTH_PORT = String(port);
    delete process.env.INDEX_CONFIG_DB;
    const app = await NestFactory.createApplicationContext(
      await AppModule.forRoot(),
      { logger: false, abortOnError: false },
    );
    try {
      const buildClient = (app.get(MongoIndexStore) as any)
        .buildClient as mongo.MongoClient;
      expect(buildClient.options.socketTimeoutMS).toBe(0);
      expect(buildClient).not.toBe(
        app.get<DatabaseConnection>(getDatabaseConnectionToken()).getClient(),
      );
      expect((await fetch(`http://127.0.0.1:${port}/health/live`)).status).toBe(
        200,
      );
      expect(
        (await fetch(`http://127.0.0.1:${port}/health/ready`)).status,
      ).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/indexes`)).status).toBe(
        404,
      );
    } finally {
      await app.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
