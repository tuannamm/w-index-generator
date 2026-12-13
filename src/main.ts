import { onShutdown, shutdownTelemetry } from '@lib-infrastructure/observability/register';
import { JsonLogger } from '@lib-infrastructure/observability';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(
    await AppModule.forRoot(),
    { abortOnError: false, logger: new JsonLogger() },
  );
  onShutdown(async () => {
    try { await app.close(); }
    finally { await shutdownTelemetry(); }
  });
}
void bootstrap().catch(async () => {
  new JsonLogger().error(
    'Index worker startup failed; check configuration and database availability',
  );
  await shutdownTelemetry();
  process.exitCode = 1;
});
