import {
  canonical,
  decide,
  extraIndexes,
  retryable,
  validateConfig,
  type IndexConfig,
  type RealIndex,
} from './index-config';
import { mongo } from 'mongoose';

const config: IndexConfig = {
  id: '1',
  db: 'example',
  collection: 'rows',
  name: 'wanted',
  keys: { a: 1, b: -1 },
  options: {},
  enabled: true,
};
const index = (
  name = 'wanted',
  keys = config.keys,
  options = {},
): RealIndex => ({ name, keys, options });
describe('index decisions', () => {
  it('conflicts on different BSON Date predicates', () => {
    expect(
      decide(
        {
          ...config,
          options: {
            partialFilterExpression: { at: { $gte: new Date('2025-01-01') } },
          },
        },
        [
          index('wanted', config.keys, {
            partialFilterExpression: { at: { $gte: new Date('2020-01-01') } },
          }),
        ],
      ).status,
    ).toBe('conflict');
  });
  it.each([
    [
      new mongo.ObjectId('000000000000000000000001'),
      new mongo.ObjectId('000000000000000000000002'),
    ],
    [
      mongo.BSON.Decimal128.fromString('1.2'),
      mongo.BSON.Decimal128.fromString('1.3'),
    ],
    [
      mongo.BSON.Long.fromString('9007199254740992'),
      mongo.BSON.Long.fromString('9007199254740993'),
    ],
    [
      new mongo.BSON.Binary(Buffer.from('first')),
      new mongo.BSON.Binary(Buffer.from('second')),
    ],
    [
      new mongo.BSON.BSONRegExp('first', 'i'),
      new mongo.BSON.BSONRegExp('second', 'i'),
    ],
    [
      new mongo.BSON.Timestamp({ t: 1, i: 1 }),
      new mongo.BSON.Timestamp({ t: 2, i: 1 }),
    ],
    [/first/i, /second/i],
  ])('compares BSON scalar types and values for %s', (first, second) => {
    expect(canonical(first)).not.toBe(canonical(second));
    expect(canonical(first)).not.toBe(canonical({}));
  });
  it('keeps BSON scalar types distinct and string delimiters unambiguous', () => {
    expect(canonical(mongo.BSON.Long.fromNumber(1))).not.toBe(
      canonical(mongo.BSON.Decimal128.fromString('1')),
    );
    expect(canonical(['x,string:y', 'z'])).not.toBe(
      canonical(['x', 'y,string:z']),
    );
  });
  it('preserves embedded document equality order but ignores query field order', () => {
    expect(
      decide(
        {
          ...config,
          options: { partialFilterExpression: { a: { $eq: { x: 1, y: 2 } } } },
        },
        [
          index('wanted', config.keys, {
            partialFilterExpression: { a: { $eq: { y: 2, x: 1 } } },
          }),
        ],
      ).status,
    ).toBe('conflict');
    expect(
      decide(
        { ...config, options: { partialFilterExpression: { a: 1, b: 2 } } },
        [
          index('wanted', config.keys, {
            partialFilterExpression: { b: 2, a: 1 },
          }),
        ],
      ).status,
    ).toBe('ready');
  });
  it.each([
    { weights: { title: 10 } },
    { default_language: 'none' },
    { language_override: 'lang' },
  ])('conflicts on non-default text options %j', (options) => {
    const text = { ...config, keys: { title: 'text' as const } };
    expect(decide(text, [index('wanted', text.keys, options)]).status).toBe(
      'conflict',
    );
    expect(
      decide({ ...text, options }, [index('wanted', text.keys, options)])
        .status,
    ).toBe('ready');
  });
  it('finds missing indexes', () => {
    expect(decide(config, [])).toEqual({ status: 'pending' });
  });
  it('matches names with normalized defaults', () => {
    expect(
      decide(
        {
          ...config,
          options: {
            unique: false,
            partialFilterExpression: {},
            collation: null,
            expireAfterSeconds: null,
          },
        },
        [index()],
      ).status,
    ).toBe('ready');
  });
  it('accepts equivalent indexes under another name', () => {
    expect(decide(config, [index('existing')])).toEqual({
      status: 'ready',
      actualName: 'existing',
    });
  });
  it('gives same-name conflicts precedence over another matching index', () => {
    expect(
      decide(config, [index('wanted', { a: -1 }), index('other')]).status,
    ).toBe('conflict');
  });
  it('preserves compound key order', () => {
    expect(decide(config, [index('wanted', { b: -1, a: 1 })]).status).toBe(
      'conflict',
    );
  });
  it.each([
    { unique: true },
    { sparse: true },
    { expireAfterSeconds: 0 },
    { partialFilterExpression: { a: { $exists: true } } },
    { collation: { locale: 'en' } },
  ])('conflicts on options %j', (options) => {
    expect(decide(config, [index('wanted', config.keys, options)]).status).toBe(
      'conflict',
    );
  });
  it('handles expanded MongoDB collation defaults', () => {
    expect(
      decide(
        { ...config, options: { collation: { locale: 'en', strength: 2 } } },
        [
          index('wanted', config.keys, {
            collation: {
              locale: 'en',
              strength: 2,
              caseLevel: false,
              version: '57.1',
            },
          }),
        ],
      ).status,
    ).toBe('ready');
  });
  it('detects non-default collation fields omitted by the config', () => {
    expect(
      decide({ ...config, options: { collation: { locale: 'en' } } }, [
        index('wanted', config.keys, {
          collation: { locale: 'en', strength: 2 },
        }),
      ]).status,
    ).toBe('conflict');
  });
  it('reports extras while retaining conflicting and equivalent indexes', () => {
    expect(
      extraIndexes(
        [config],
        [index('_id_', { _id: 1 }), index('other'), index('extra', { z: 1 })],
      ).map((real) => real.name),
    ).toEqual(['extra']);
  });
  it.each([11000, 67, 85, 86, 2, 9])(
    'does not retry data or definition error %i',
    (code) => {
      expect(retryable({ code })).toBe(false);
    },
  );
  it.each([6, 50, 91, 11600])('retries transient error %i', (code) => {
    expect(retryable({ code })).toBe(true);
  });
  it('retries network errors but not unknown errors', () => {
    expect(retryable({ name: 'MongoNetworkError' })).toBe(true);
    expect(retryable(new Error('unknown'))).toBe(false);
  });
  it.each([
    { keys: {} },
    { keys: { a: 0 } },
    { db: 'bad/name' },
    { collection: 'system.users' },
    { options: { expireAfterSeconds: -1 } },
    { options: { hidden: true } },
    { options: { unique: 'true' } },
  ])('rejects invalid human input %j', (change) => {
    expect(() =>
      validateConfig({ ...config, ...change } as IndexConfig),
    ).toThrow();
  });
});
