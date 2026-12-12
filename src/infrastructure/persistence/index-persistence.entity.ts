import { Entity, Field } from '@lib-infrastructure/database';
import { Schema } from 'mongoose';
import type {
  IndexConfig,
  IndexKeys,
  IndexOptions,
  IndexStatus,
  RealIndex,
} from '../../domain/index-config';

@Entity({ collection: 'index_configs', autoIndex: false })
export class IndexConfigEntity {
  _id: unknown;
  @Field({ type: String, required: true }) db: string;
  @Field({ type: String, required: true }) collection: string;
  @Field({ type: String, required: true }) name: string;
  @Field({ type: Schema.Types.Mixed, required: true }) keys: IndexKeys;
  @Field({ type: Schema.Types.Mixed }) options: IndexOptions;
  @Field({ type: Boolean }) enabled: boolean;
  @Field({ type: String }) status?: IndexStatus;
  @Field({ type: String }) lastError?: string | null;
  @Field({ type: Date }) appliedAt?: Date | null;
}
export class IndexMapper {
  static config(entity: Record<string, any>): IndexConfig {
    return {
      id: entity._id,
      db: entity.db,
      collection: entity.collection,
      name: entity.name,
      keys: entity.keys,
      options: entity.options ?? {},
      enabled: entity.enabled === true,
      status: entity.status,
      lastError: entity.lastError,
    };
  }
  static index(entity: Record<string, any>): RealIndex {
    const {
      name,
      key,
      unique,
      sparse,
      partialFilterExpression,
      expireAfterSeconds,
      collation,
    } = entity;
    const keys = Object.fromEntries(
      Object.entries(key).flatMap(([field, direction]) => {
        if (field === '_fts')
          return Object.keys(entity.weights ?? {}).map((textField) => [
            textField,
            'text',
          ]);
        return field === '_ftsx' ? [] : [[field, direction]];
      }),
    ) as IndexKeys;
    return {
      name,
      keys,
      options: {
        unique,
        sparse,
        partialFilterExpression,
        expireAfterSeconds,
        collation,
        weights: entity.weights,
        default_language: entity.default_language,
        language_override: entity.language_override,
      },
    };
  }
  static definition(config: IndexConfig): Record<string, unknown> {
    return {
      db: config.db,
      collection: config.collection,
      name: config.name,
      keys: config.keys,
      options: config.options,
      enabled: true,
    };
  }
}
