import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { seedDemoData } from '../src/demo/seed';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule);
  try {
    await seedDemoData(app);
  } finally {
    await app.close();
  }
}
void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
