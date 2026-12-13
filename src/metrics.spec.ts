import { meter } from '@lib-infrastructure/observability';
import { IndexMetrics } from './metrics';

jest.mock('@lib-infrastructure/observability', () => ({ meter: jest.fn() }));

test('observes index status counts and throttles queries', async () => {
  let collect!: (result: { observe: jest.Mock }) => Promise<void>;
  const gauge = { addCallback: jest.fn((callback) => { collect = callback; }), removeCallback: jest.fn() };
  jest.mocked(meter).mockReturnValue({ createObservableGauge: () => gauge } as never);
  const aggregate = jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue([{ _id: 'ready', count: 4 }, { _id: null, count: 1 }]) });
  const metrics = new IndexMetrics({ configsCollection: { aggregate } } as never);
  const observe = jest.fn();
  await collect({ observe });
  await collect({ observe });
  expect(aggregate).toHaveBeenCalledTimes(1);
  expect(aggregate).toHaveBeenCalledWith(
    [{ $group: { _id: '$status', count: { $sum: 1 } } }],
    { hint: 'index_configs_status', maxTimeMS: 2000 },
  );
  expect(observe).toHaveBeenCalledWith(4, { status: 'ready' });
  expect(observe).toHaveBeenCalledWith(1, { status: 'unknown' });
  metrics.onModuleDestroy();
  expect(gauge.removeCallback).toHaveBeenCalledWith(collect);
});
