import type {
  IndexConfig,
  IndexStatus,
  RealIndex,
} from '../domain/index-config';

export interface Target {
  db: string;
  collection: string;
}
export interface IndexReport {
  startedAt: Date;
  finishedAt?: Date;
  missing: unknown[];
  extra: unknown[];
  conflicting: unknown[];
  failed: unknown[];
  present: unknown[];
  usage: unknown[];
}
export interface IndexStore {
  acquire(): Promise<boolean>;
  renew(): Promise<boolean>;
  release(): Promise<void>;
  configs(): Promise<IndexConfig[]>;
  targets(configs: IndexConfig[]): Promise<Target[]>;
  indexes(target: Target): Promise<RealIndex[]>;
  usage(target: Target): Promise<unknown[]>;
  current(config: IndexConfig): Promise<boolean>;
  status(
    config: IndexConfig,
    status: IndexStatus,
    error?: string,
  ): Promise<void>;
  create(config: IndexConfig): Promise<void>;
  activeBuilds(target?: Target & { name: string }): Promise<boolean>;
  report(report: IndexReport): Promise<void>;
}
