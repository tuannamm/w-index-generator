import { Module, type DynamicModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { mongo } from 'mongoose';
import { HealthModule } from '@lib-infrastructure/core';
import {
  DatabaseModule,
  createDatabaseIndicator,
  getDatabaseConnectionToken,
  type DatabaseConnection,
} from '@lib-infrastructure/database';
import { resolveConfig } from './bootstrap/config';
import { IndexMetrics } from './metrics';
import { IndexReconciler } from './application/index-reconciler';
import { MongoIndexStore } from './infrastructure/persistence/mongo-index.store';
import { IndexWorker } from './infrastructure/reconciliation/index-worker';

@Module({})
export class AppModule {
  static async forRoot(): Promise<DynamicModule> {
    const configModule = await ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
    });
    const config = resolveConfig();
    const database = DatabaseModule.forRoot({
      autoIndex: false,
    });
    return {
      module: AppModule,
      imports: [
        configModule,
        database,
        HealthModule.forRootAsync({
          imports: [database],
          inject: [getDatabaseConnectionToken()],
          useFactory: (connection: DatabaseConnection) => ({
            indicators: [createDatabaseIndicator(connection)],
          }),
        }),
      ],
      providers: [
        {
          provide: MongoIndexStore,
          inject: [getDatabaseConnectionToken()],
          useFactory: (connection: DatabaseConnection) =>
            new MongoIndexStore(
              connection.getClient(),
              connection.name,
              config,
              // Keep long builds off the bounded control connection and heartbeat pool.
              new mongo.MongoClient(process.env.MONGODB_URI!, {
                socketTimeoutMS: 0,
                serverSelectionTimeoutMS: 3000,
                connectTimeoutMS: 3000,
                maxPoolSize: 1,
              }),
            ),
        },
        {
          provide: IndexMetrics,
          inject: [MongoIndexStore],
          useFactory: (store: MongoIndexStore) => new IndexMetrics(store),
        },
        {
          provide: IndexReconciler,
          inject: [MongoIndexStore],
          useFactory: (store: MongoIndexStore) =>
            new IndexReconciler(store, undefined, config.leaseMs),
        },
        {
          provide: IndexWorker,
          inject: [MongoIndexStore, IndexReconciler],
          useFactory: (store: MongoIndexStore, reconciler: IndexReconciler) =>
            new IndexWorker(store.configsCollection, reconciler, config),
        },
      ],
    };
  }
}
