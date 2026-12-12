import { IndexReconciler } from './index-reconciler';
import type { IndexStore } from './index-store.port';
import type { IndexConfig } from '../domain/index-config';
import { IndexWorker } from '../infrastructure/reconciliation/index-worker';
import { resolveConfig } from '../bootstrap/config';

function fixture(leaseMs = 120000) {
  const config: IndexConfig = {
    id: '1',
    db: 'db',
    collection: 'rows',
    name: 'idx',
    keys: { x: 1 },
    options: {},
    enabled: true,
  };
  const store = {
    acquire: jest.fn(async () => true),
    renew: jest.fn(async () => true),
    release: jest.fn(async () => {}),
    configs: jest.fn(async () => [config]),
    targets: jest.fn(async () => [{ db: 'db', collection: 'rows' }]),
    indexes: jest.fn(async () => []),
    usage: jest.fn(async () => []),
    current: jest.fn(async () => true),
    status: jest.fn(async () => {}),
    create: jest.fn(async () => {}),
    activeBuilds: jest.fn(async () => false),
    report: jest.fn(async () => {}),
  };
  const delay = jest.fn(async () => {});
  return {
    config,
    store,
    delay,
    reconciler: new IndexReconciler(store as IndexStore, delay, leaseMs),
  };
}
describe('index reconciler', () => {
  it('bounds shutdown of a stuck build, stops heartbeat, and lets the lease expire', async () => {
    jest.useFakeTimers();
    const { store, reconciler } = fixture(30);
    let finish!: () => void;
    store.create.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const run = reconciler.reconcile().catch(() => undefined);
    const worker = new IndexWorker({} as any, reconciler, {
      ...resolveConfig({}),
      shutdownDrainMs: 25,
    });
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(store.create).toHaveBeenCalledTimes(1);
      const destroy = worker.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(25);
      await destroy;
      const renewals = store.renew.mock.calls.length;
      await jest.advanceTimersByTimeAsync(100);
      expect(store.renew).toHaveBeenCalledTimes(renewals);
      expect(store.release).not.toHaveBeenCalled();
      await reconciler.reconcile();
      expect(store.create).toHaveBeenCalledTimes(1);
      finish();
      await run;
      expect(store.release).not.toHaveBeenCalled();
    } finally {
      finish?.();
      await run;
      jest.useRealTimers();
    }
  });
  it('moves building to ready and writes one report', async () => {
    const { store, reconciler } = fixture();
    await reconciler.reconcile();
    expect(
      store.status.mock.calls.map((call) => (call as unknown[])[1]),
    ).toEqual(['building', 'ready']);
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(store.report).toHaveBeenCalledTimes(1);
    expect(store.release).toHaveBeenCalledTimes(1);
  });
  it('retries transient failures three times with exponential backoff', async () => {
    const { store, delay, reconciler } = fixture();
    store.create.mockRejectedValue(
      Object.assign(new Error('stepdown'), { code: 91 }),
    );
    await reconciler.reconcile();
    expect(store.create).toHaveBeenCalledTimes(3);
    expect(delay.mock.calls).toEqual([[1000], [2000]]);
    expect(store.status).toHaveBeenLastCalledWith(
      expect.anything(),
      'failed',
      expect.stringContaining('Retry attempts exhausted'),
    );
  });
  it('fails duplicate data immediately and does not retry unchanged permanent failures', async () => {
    const { config, store, delay, reconciler } = fixture();
    store.create.mockRejectedValue(
      Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
    );
    await reconciler.reconcile();
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
    const call = store.status.mock.calls.at(-1) as unknown as [
      IndexConfig,
      'failed',
      string,
    ];
    config.status = 'failed';
    config.lastError = call[2];
    await reconciler.reconcile();
    expect(store.create).toHaveBeenCalledTimes(1);
    config.keys = { y: 1 };
    await reconciler.reconcile();
    expect(store.create).toHaveBeenCalledTimes(2);
  });
  it('does nothing when another instance owns the lease', async () => {
    const { store, reconciler } = fixture();
    store.acquire.mockResolvedValue(false);
    await reconciler.reconcile();
    expect(store.configs).not.toHaveBeenCalled();
  });
  it('stops when the lease is lost', async () => {
    const { store, reconciler } = fixture();
    store.renew.mockResolvedValue(false);
    await expect(reconciler.reconcile()).rejects.toThrow('lease lost');
    expect(store.create).not.toHaveBeenCalled();
    expect(store.release).toHaveBeenCalled();
  });
  it('ignores stale definitions edited during a run', async () => {
    const { store, reconciler } = fixture();
    store.current.mockResolvedValue(false);
    await reconciler.reconcile();
    expect(store.create).not.toHaveBeenCalled();
    expect(store.status).not.toHaveBeenCalled();
  });
  it('marks malformed input failed without creating an index', async () => {
    const { config, store, reconciler } = fixture();
    config.keys = {};
    await reconciler.reconcile();
    expect(store.status).toHaveBeenCalledWith(
      config,
      'failed',
      expect.stringContaining('non-empty'),
    );
    expect(store.create).not.toHaveBeenCalled();
  });
  it.each(['lost', 'error'])(
    'stops after a heartbeat reports lease %s during a build',
    async (mode) => {
      jest.useFakeTimers();
      const { config, store, reconciler } = fixture(30);
      store.configs.mockResolvedValue([
        config,
        { ...config, id: '2', name: 'second', keys: { y: 1 } },
      ]);
      let finish!: () => void;
      store.create.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const run = reconciler.reconcile();
      const rejection = expect(run).rejects.toThrow('lease lost');
      try {
        await jest.advanceTimersByTimeAsync(0);
        expect(store.create).toHaveBeenCalledTimes(1);
        if (mode === 'lost') store.renew.mockResolvedValue(false);
        else store.renew.mockRejectedValue(new Error('heartbeat unavailable'));
        await jest.advanceTimersByTimeAsync(40);
        store.renew.mockResolvedValue(true);
        finish();
        await rejection;
        expect(store.create).toHaveBeenCalledTimes(1);
        expect(
          store.status.mock.calls.map((call) => (call as unknown[])[1]),
        ).toEqual(['building']);
        expect(store.release).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        finish?.();
        jest.useRealTimers();
      }
    },
  );
});
