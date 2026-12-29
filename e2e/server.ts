import 'reflect-metadata';
import { join, resolve } from 'node:path';
import { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createServer } from 'vite';

async function start() {
  const [, , port, paywall] = process.argv;
  const origin = `http://127.0.0.1:${port}`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    FRONTEND_ORIGIN: origin,
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: 'earth-e2e-test-sessions-only-123456789',
    SEED_DEMO_DATA: 'false',
    AUTH_TEST_DELIVERY: 'off',
    TRUST_PROXY: 'loopback',
    POSTGIS_URL: '',
    TRIPS_DATABASE_PATH: join(process.env.EARTH_E2E_DB_DIR!, `${port}.sqlite`),
    PAYWALL_ENABLED: paywall,
    PAYMENT_INR_PER_USD: '8500',
    RAZORPAY_KEY_ID: 'e2e-test-key',
    RAZORPAY_KEY_SECRET: 'e2e-test-secret',
  });
  const [{ AppModule }, { configureApp }] = await Promise.all([
    import('../src/app.module'),
    import('../src/configure-app'),
  ]);
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error'],
  });

  type Checkout = {
    id: string;
    reference_id: string;
    amount: number;
    currency: string;
    callback_url: string;
    short_url: string;
    status: string;
    amount_paid: number;
    payments: { amount: number; status: string; created_at: number }[];
  };
  const links = new Map<string, Checkout>();
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== 'https://api.razorpay.com') return fetch(input, options);
    if (url.pathname === '/v1/payment_links' && options?.method === 'POST') {
      const body = JSON.parse(String(options.body));
      const id = `plink_E2E${links.size + 1}`;
      const link = {
        ...body,
        id,
        short_url: `https://rzp.io/i/${id}`,
        status: 'created',
        amount_paid: 0,
        payments: [],
      } as Checkout;
      links.set(id, link);
      return Response.json(link);
    }
    const link = links.get(url.pathname.split('/').at(-1)!);
    return link ? Response.json(link) : new Response(null, { status: 404 });
  };

  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as AddressInfo;
  const vite = await createServer({
    root: resolve('../earth-frontend'),
    server: {
      host: '127.0.0.1',
      port: Number(port),
      strictPort: true,
      proxy: { '/api': `http://127.0.0.1:${address.port}` },
    },
    plugins: [
      {
        name: 'earth-e2e-hosted-checkout',
        configureServer(server) {
          server.middlewares.use('/__e2e/checkout', (req, res) => {
            const url = new URL(req.url ?? '/', origin);
            const link = links.get(url.pathname.slice(1));
            if (!link) {
              res.writeHead(404).end();
              return;
            }
            const outcome = url.searchParams.get('outcome');
            if (outcome === 'capture') {
              link.status = 'paid';
              link.amount_paid = link.amount;
              link.payments = [
                {
                  amount: link.amount,
                  status: 'captured',
                  created_at: Math.floor(Date.now() / 1000),
                },
              ];
            }
            if (outcome === 'cancel') link.status = 'cancelled';
            if (outcome === 'capture' || outcome === 'cancel') {
              res.writeHead(302, { location: link.callback_url }).end();
              return;
            }
            res
              .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
              .end(
                `<h1>Razorpay test checkout</h1><p>${link.currency} ${(link.amount / 100).toFixed(2)}</p>
              <a href="?outcome=capture">Complete payment</a>
              <a href="?outcome=cancel">Cancel checkout</a>`,
              );
          });
        },
      },
    ],
  });
  await vite.listen();
  process.once('SIGTERM', () => {
    void vite.close();
  });
}

void start().catch((error) => {
  console.error(error);
  process.exit(1);
});
