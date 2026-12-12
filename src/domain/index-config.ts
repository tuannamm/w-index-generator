export type IndexStatus =
  'pending' | 'building' | 'ready' | 'failed' | 'conflict';
export type IndexKeys = Record<
  string,
  1 | -1 | 'text' | 'hashed' | '2dsphere' | '2d'
>;
export interface IndexOptions {
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: Record<string, unknown> | null;
  expireAfterSeconds?: number | null;
  collation?: { locale: string; [key: string]: unknown } | null;
  weights?: Record<string, number>;
  default_language?: string;
  language_override?: string;
}
export interface IndexConfig {
  id: unknown;
  db: string;
  collection: string;
  name: string;
  keys: IndexKeys;
  options: IndexOptions;
  enabled: boolean;
  status?: IndexStatus;
  lastError?: string | null;
}
export interface RealIndex {
  name: string;
  keys: IndexKeys;
  options: IndexOptions;
  collectionCollation?: IndexOptions['collation'];
}
export function canonical(value: unknown, ordered = false): string {
  if (value instanceof Date) return `Date(${value.getTime()})`;
  if (value instanceof RegExp)
    return `RegExp(${JSON.stringify([value.source, value.flags])})`;
  if (value instanceof Uint8Array)
    return canonical({
      _bsontype: 'Binary',
      toExtendedJSON: () => ({
        $binary: {
          base64: Buffer.from(value).toString('base64'),
          subType: '00',
        },
      }),
    });
  if (
    value &&
    typeof value === 'object' &&
    '_bsontype' in value &&
    'toExtendedJSON' in value &&
    typeof value.toExtendedJSON === 'function'
  )
    return `${String(value._bsontype)}(${canonical(value.toExtendedJSON({ relaxed: false }), true)})`;
  if (Array.isArray(value))
    return `[${value.map((item) => canonical(item, ordered)).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(ordered ? () => 0 : ([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v, ordered)}`)
      .join(',')}}`;
  return typeof value === 'string'
    ? JSON.stringify(value)
    : `${typeof value}:${String(value)}`;
}
function queryCanonical(query: Record<string, unknown>): string {
  return canonical(
    Object.fromEntries(
      Object.entries(query).map(([field, value]) => {
        if (['$and', '$or', '$nor'].includes(field) && Array.isArray(value))
          return [field, value.map((item) => queryCanonical(item))];
        if (
          value &&
          typeof value === 'object' &&
          Object.keys(value).some((key) => key.startsWith('$'))
        )
          return [
            field,
            Object.fromEntries(
              Object.entries(value).map(([operator, operand]) => [
                operator,
                canonical(operand, true),
              ]),
            ),
          ];
        return [field, canonical(value, true)];
      }),
    ),
  );
}
export function normalizedOptions(
  options: IndexOptions = {},
  textFields: string[] = [],
) {
  const collation = options.collation;
  const normalizedCollation =
    collation && collation.locale !== 'simple'
      ? {
          caseLevel: false,
          caseFirst: 'off',
          strength: 3,
          numericOrdering: false,
          alternate: 'non-ignorable',
          maxVariable: 'punct',
          normalization: false,
          backwards: false,
          ...Object.fromEntries(
            Object.entries(collation).filter(([key]) => key !== 'version'),
          ),
          locale: collation.locale,
        }
      : undefined;
  return {
    ...(options.unique ? { unique: true } : {}),
    ...(options.sparse ? { sparse: true } : {}),
    ...(options.partialFilterExpression &&
    Object.keys(options.partialFilterExpression).length
      ? {
          partialFilterExpression: queryCanonical(
            options.partialFilterExpression,
          ),
        }
      : {}),
    ...(options.expireAfterSeconds != null
      ? { expireAfterSeconds: options.expireAfterSeconds }
      : {}),
    ...(normalizedCollation ? { collation: normalizedCollation } : {}),
    ...(textFields.length
      ? {
          weights: {
            ...Object.fromEntries(textFields.map((field) => [field, 1])),
            ...options.weights,
          },
          default_language: options.default_language ?? 'english',
          language_override: options.language_override ?? 'language',
        }
      : {}),
  };
}
export function equivalent(config: IndexConfig, real: RealIndex): boolean {
  const keys = (value: IndexKeys) => {
    const text = Object.entries(value)
      .filter(([, direction]) => direction === 'text')
      .sort(([a], [b]) => a.localeCompare(b));
    let inserted = false;
    return Object.entries(value).flatMap((entry) => {
      if (entry[1] !== 'text') return [entry];
      if (inserted) return [];
      inserted = true;
      return text;
    });
  };
  if (JSON.stringify(keys(config.keys)) !== JSON.stringify(keys(real.keys)))
    return false;
  const textFields = Object.keys(config.keys).filter(
    (field) => config.keys[field] === 'text',
  );
  const wanted = normalizedOptions(
    {
      ...config.options,
      collation: config.options.collation ?? real.collectionCollation,
    },
    textFields,
  );
  const actual = normalizedOptions(real.options, textFields);
  return canonical(wanted) === canonical(actual);
}
export function decide(
  config: IndexConfig,
  indexes: RealIndex[],
): { status: 'ready' | 'pending' | 'conflict'; actualName?: string } {
  const sameName = indexes.find((index) => index.name === config.name);
  if (sameName)
    return {
      status: equivalent(config, sameName) ? 'ready' : 'conflict',
      actualName: sameName.name,
    };
  const sameDefinition = indexes.find((index) => equivalent(config, index));
  return sameDefinition
    ? { status: 'ready', actualName: sameDefinition.name }
    : { status: 'pending' };
}
export function extraIndexes(
  configs: IndexConfig[],
  indexes: RealIndex[],
): RealIndex[] {
  return indexes.filter(
    (index) =>
      index.name !== '_id_' &&
      !configs.some(
        (config) => config.name === index.name || equivalent(config, index),
      ),
  );
}
export function retryable(error: unknown): boolean {
  const e = error as {
    code?: number;
    name?: string;
    hasErrorLabel?: (label: string) => boolean;
  };
  if ([11000, 11001, 67, 85, 86, 2, 9, 14, 197].includes(e?.code ?? 0))
    return false;
  return (
    [6, 7, 50, 89, 91, 189, 262, 9001, 10107, 11600, 11602, 13435].includes(
      e?.code ?? 0,
    ) ||
    [
      'MongoNetworkError',
      'MongoNetworkTimeoutError',
      'MongoServerSelectionError',
    ].includes(e?.name ?? '') ||
    e?.hasErrorLabel?.('RetryableWriteError') === true
  );
}
export function validateConfig(config: IndexConfig): void {
  for (const [field, value] of Object.entries({
    db: config.db,
    collection: config.collection,
    name: config.name,
  }))
    if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
      throw new Error(`Invalid ${field}`);
  if (config.collection.startsWith('system.') || /[/\\."$ ]/.test(config.db))
    throw new Error('Invalid target namespace');
  if (
    !config.keys ||
    typeof config.keys !== 'object' ||
    Array.isArray(config.keys) ||
    !Object.keys(config.keys).length
  )
    throw new Error('Index keys must be a non-empty document');
  for (const [key, direction] of Object.entries(config.keys))
    if (
      !key ||
      key.includes('\0') ||
      ![1, -1, 'text', 'hashed', '2dsphere', '2d'].includes(direction)
    )
      throw new Error('Invalid index key');
  if (
    !config.options ||
    typeof config.options !== 'object' ||
    Array.isArray(config.options)
  )
    throw new Error('Invalid index options');
  for (const key of Object.keys(config.options))
    if (
      ![
        'unique',
        'sparse',
        'partialFilterExpression',
        'expireAfterSeconds',
        'collation',
        'weights',
        'default_language',
        'language_override',
      ].includes(key)
    )
      throw new Error(`Unsupported index option: ${key}`);
  for (const key of ['unique', 'sparse'] as const)
    if (
      config.options[key] !== undefined &&
      typeof config.options[key] !== 'boolean'
    )
      throw new Error(`Invalid ${key}`);
  const ttl = config.options.expireAfterSeconds;
  if (ttl != null && (!Number.isSafeInteger(ttl) || ttl < 0))
    throw new Error('Invalid expireAfterSeconds');
  for (const key of ['partialFilterExpression', 'collation'] as const) {
    const value = config.options[key];
    if (value != null && (typeof value !== 'object' || Array.isArray(value)))
      throw new Error(`Invalid ${key}`);
  }
  if (
    config.options.collation &&
    typeof config.options.collation.locale !== 'string'
  )
    throw new Error('Collation locale must be a string');
  if (
    config.options.weights &&
    (typeof config.options.weights !== 'object' ||
      Array.isArray(config.options.weights) ||
      Object.values(config.options.weights).some(
        (weight) => !Number.isInteger(weight) || weight < 1 || weight > 99999,
      ))
  )
    throw new Error('Invalid text weights');
  for (const key of ['default_language', 'language_override'] as const)
    if (
      config.options[key] !== undefined &&
      (typeof config.options[key] !== 'string' || !config.options[key]?.trim())
    )
      throw new Error(`Invalid ${key}`);
}
