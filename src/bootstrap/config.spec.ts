import { resolveConfig } from './config';

describe('worker config', () => {
  it('defaults to the connected database and hourly reconciliation', () => {
    expect(resolveConfig({})).toMatchObject({
      configDb: undefined,
      intervalMs: 3600000,
      buildTimeoutMs: 0,
      shutdownDrainMs: 10000,
    });
  });
  it('accepts a separate config database and millisecond interval', () => {
    expect(
      resolveConfig({
        INDEX_CONFIG_DB: 'configs',
        INDEX_RECONCILE_INTERVAL: '500',
      }),
    ).toMatchObject({ configDb: 'configs', intervalMs: 500 });
  });
  it.each(['0', '-1', '1.5', 'oops', '2147483648'])(
    'rejects invalid intervals %s',
    (interval) => {
      expect(() =>
        resolveConfig({ INDEX_RECONCILE_INTERVAL: interval }),
      ).toThrow('INDEX_RECONCILE_INTERVAL');
    },
  );
  it('rejects invalid configuration database names', () => {
    expect(() => resolveConfig({ INDEX_CONFIG_DB: 'bad/name' })).toThrow(
      'INDEX_CONFIG_DB',
    );
  });
  it('accepts an explicit long build timeout', () => {
    expect(
      resolveConfig({ INDEX_BUILD_TIMEOUT_MS: '21600000' }).buildTimeoutMs,
    ).toBe(21600000);
  });
  it('accepts an explicit shutdown drain duration', () => {
    expect(
      resolveConfig({ INDEX_SHUTDOWN_DRAIN_MS: '25' }).shutdownDrainMs,
    ).toBe(25);
  });
  it.each(['-1', '1.5', 'oops', '2147483648'])(
    'rejects invalid drain durations %s',
    (duration) => {
      expect(() =>
        resolveConfig({ INDEX_SHUTDOWN_DRAIN_MS: duration }),
      ).toThrow('INDEX_SHUTDOWN_DRAIN_MS');
    },
  );
  it.each(['-1', '1.5', 'oops', 'Infinity', '9007199254740992'])(
    'rejects invalid build timeouts %s',
    (timeout) => {
      expect(() => resolveConfig({ INDEX_BUILD_TIMEOUT_MS: timeout })).toThrow(
        'INDEX_BUILD_TIMEOUT_MS',
      );
    },
  );
});
