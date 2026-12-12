import { Logger } from '@nestjs/common';
import { mongo } from 'mongoose';
import { MongoIndexStore } from './mongo-index.store';
import { resolveConfig } from '../../bootstrap/config';

describe('server build discovery', () => {
  it('does not close the build connection during a pending server command', async () => {
    let finish!: () => void;
    const builder = {
      db: () => ({
        collection: () => ({
          createIndex: () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        }),
      }),
      close: jest.fn(async () => undefined),
    };
    const control = { db: () => ({ collection: jest.fn() }) };
    const store = new MongoIndexStore(
      control as unknown as mongo.MongoClient,
      'db',
      resolveConfig({}),
      builder as unknown as mongo.MongoClient,
    );
    const run = store.create({
      id: '1',
      db: 'db',
      collection: 'rows',
      name: 'index',
      keys: { x: 1 },
      options: {},
      enabled: true,
    });
    await store.onModuleDestroy();
    expect(builder.close).not.toHaveBeenCalled();
    finish();
    await run;
    expect(builder.close).toHaveBeenCalledTimes(1);
  });
  const fixture = () => {
    const query = jest.fn(async () => [] as unknown[]);
    const aggregate = jest.fn(() => ({ toArray: query }));
    const client = {
      db: jest.fn(() => ({ collection: jest.fn(), aggregate })),
    };
    const store = new MongoIndexStore(
      client as unknown as mongo.MongoClient,
      'db',
      resolveConfig({}),
    );
    return { store, query, aggregate, client };
  };
  it('checks all users and databases for createIndexes or build progress', async () => {
    const { store, query, aggregate, client } = fixture();
    query.mockResolvedValue([{}]);
    expect(await store.activeBuilds()).toBe(true);
    expect(client.db).toHaveBeenLastCalledWith('admin');
    const pipeline = aggregate.mock.calls[0] as unknown as [unknown[]];
    expect(pipeline[0][0]).toEqual({
      $currentOp: { allUsers: true, idleConnections: false },
    });
    expect(JSON.stringify(pipeline[0])).toContain('command.createIndexes');
    expect(JSON.stringify(pipeline[0])).toContain('msg');
  });
  it('warns once and falls back to leases when inprog is denied', async () => {
    const { store, query } = fixture();
    query.mockRejectedValue(
      Object.assign(new Error('Unauthorized'), { code: 13 }),
    );
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    try {
      expect(await store.activeBuilds()).toBe(false);
      expect(
        await store.activeBuilds({
          db: 'db',
          collection: 'rows',
          name: 'index',
        }),
      ).toBe(false);
      expect(query).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('inprog'));
    } finally {
      warning.mockRestore();
    }
  });
  it('limits readiness discovery to the actual namespace and index name', async () => {
    const { store, query, aggregate } = fixture();
    query.mockResolvedValue([{}]);
    expect(
      await store.activeBuilds({
        db: 'tenant',
        collection: 'rows',
        name: 'existing_alias',
      }),
    ).toBe(true);
    const pipeline = aggregate.mock.calls[0] as unknown as [
      Array<Record<string, any>>,
    ];
    expect(pipeline[0][1].$match).toMatchObject({
      ns: 'tenant.rows',
      'command.indexes.name': 'existing_alias',
    });
  });
  it('omits nullish creation options and preserves explicit values', async () => {
    const createIndex = jest.fn(async () => undefined);
    const client = { db: () => ({ collection: () => ({ createIndex }) }) };
    const store = new MongoIndexStore(
      client as unknown as mongo.MongoClient,
      'db',
      resolveConfig({}),
    );
    await store.create({
      id: '1',
      db: 'db',
      collection: 'rows',
      name: 'index',
      keys: { x: 1 },
      enabled: true,
      options: {
        collation: { locale: 'simple' },
        expireAfterSeconds: 0,
        unique: false,
        sparse: undefined,
        partialFilterExpression: null,
      },
    });
    expect(createIndex).toHaveBeenCalledWith(
      { x: 1 },
      {
        name: 'index',
        collation: { locale: 'simple' },
        expireAfterSeconds: 0,
        unique: false,
      },
    );
  });
  it('does not bypass discovery on a transient failure', async () => {
    const { store, query } = fixture();
    query.mockRejectedValue(new Error('network unavailable'));
    await expect(store.activeBuilds()).rejects.toThrow('network unavailable');
  });
});
