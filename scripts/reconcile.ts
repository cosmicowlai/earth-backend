import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { Billing } from '../src/community/billing';
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    if (process.env.PAYWALL_ENABLED !== 'true')
      throw new Error('Billing is disabled');
    await app.get(Billing).sweep();
  } finally {
    await app.close();
  }
}
void main();
