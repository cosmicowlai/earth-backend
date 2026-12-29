import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { resetDemoData } from '../src/demo/reset';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule);
  try {
    await resetDemoData(app);
    console.log(
      'Demo fixtures restored. Accounts and non-demo content preserved.',
    );
  } finally {
    await app.close();
  }
}
void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
