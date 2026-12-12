import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(
    await AppModule.forRoot(),
    { abortOnError: false },
  );
  app.enableShutdownHooks();
}
void bootstrap().catch(() => {
  console.error(
    'Index worker startup failed; check configuration and database availability',
  );
  process.exitCode = 1;
});
