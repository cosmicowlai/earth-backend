import {
  ConflictException,
  Logger,
  ForbiddenException,
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { TRIPS_DATABASE } from '../trips/trips.service';
import {
  paywallEnabled,
  magnetEnabled,
  trialUntil,
  magnetAccess,
  magnetAccessPeriod,
  dayMs,
} from './paid-access';
import { withScheduleWrite } from './plan-schedule';

const magnetPassDuration = 30 * dayMs;
const products = { boost: 50, magnet: 400 } as const;
export type Product = keyof typeof products;
export type Currency = 'USD' | 'INR';

type Order = {
  id: string;
  user_id: string;
  product: Product;
  currency: Currency;
  amount: number;
  expires_at: number;
  provider_id: string | null;
  checkout_url: string | null;
  status: 'pending' | 'paid' | 'closed' | 'reversed';
};

type PaymentLink = {
  id: string;
  reference_id: string;
  short_url: string;
  amount: number;
  amount_paid: number;
  payments:
    | {
        payment_id?: string;
        amount: number;
        created_at: number;
        status: string;
      }[]
    | null;
  currency: string;
  status: string;
};

function inrAmount(product: Product) {
  return Math.round(
    (products[product] * Number(process.env.PAYMENT_INR_PER_USD)) / 100,
  );
}

@Injectable()
export class Billing {
  constructor(@Inject(TRIPS_DATABASE) private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS billing_orders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        product TEXT NOT NULL CHECK (product IN ('boost', 'magnet')),
        currency TEXT NOT NULL CHECK (currency IN ('USD', 'INR')),
        amount INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        provider_id TEXT UNIQUE,
        checkout_url TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        access_until INTEGER,
        consumed_at INTEGER,
        paid_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS billing_user_product ON billing_orders(user_id, product);
      CREATE UNIQUE INDEX IF NOT EXISTS billing_pending_product
        ON billing_orders(user_id, product) WHERE status = 'pending';
    `);
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('billing_orders') WHERE name = 'paid_at'",
        )
        .get()
    )
      db.exec('ALTER TABLE billing_orders ADD COLUMN paid_at INTEGER');
    for (const [name, type] of [
      ['payment_id', 'TEXT'],
      ['checked_at', 'INTEGER'],
    ] as const) {
      if (
        !db
          .prepare(
            "SELECT 1 FROM pragma_table_info('billing_orders') WHERE name=?",
          )
          .get(name)
      )
        db.exec(`ALTER TABLE billing_orders ADD COLUMN ${name} ${type}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS billing_due ON billing_orders(status,checked_at);
    CREATE TABLE IF NOT EXISTS boost_redemptions(order_id TEXT PRIMARY KEY REFERENCES billing_orders(id) ON DELETE CASCADE,kind TEXT NOT NULL,plan_id TEXT NOT NULL,expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS billing_payment ON billing_orders(payment_id);
    CREATE TABLE IF NOT EXISTS payment_events(
      entity TEXT PRIMARY KEY,payment TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS payment_events_by_payment ON payment_events(payment);`);
  }

  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private readonly logger = new Logger(Billing.name);
  onModuleInit() {
    if (!paywallEnabled()) return;
    this.timer = setInterval(
      () =>
        void this.sweep().catch(() =>
          this.logger.error('Payment reconciliation failed'),
        ),
      30000,
    );
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async sweep() {
    if (this.running) return;
    this.running = true;
    try {
      this.db
        .prepare(
          "UPDATE billing_orders SET status='closed' WHERE status='pending' AND provider_id IS NULL AND expires_at<=?",
        )
        .run(Date.now());
      const orders = this.db
        .prepare(
          `SELECT * FROM billing_orders WHERE status='pending' AND provider_id IS NOT NULL AND (checked_at IS NULL OR checked_at < ?) ORDER BY checked_at, rowid LIMIT 20`,
        )
        .all(Date.now() - 60000) as Order[];
      for (const order of orders) {
        this.db
          .prepare('UPDATE billing_orders SET checked_at=? WHERE id=?')
          .run(Date.now(), order.id);
        try {
          await this.reconcile(order);
          if (
            order.checkout_url === null &&
            this.pending(order.user_id, order.product)?.id === order.id
          ) {
            await this.gateway('/' + order.provider_id + '/cancel', {});
            await this.reconcile(order);
          }
        } catch {
          this.logger.warn('Payment reconciliation deferred');
        }
      }
    } finally {
      this.running = false;
    }
  }

  private applyEvents(payment: string) {
    this.db
      .prepare(
        `UPDATE billing_orders SET status=CASE WHEN EXISTS(
      SELECT 1 FROM payment_events WHERE payment=? AND state IN ('refunded','disputed','lost')
    ) THEN 'reversed' ELSE 'paid' END WHERE payment_id=? AND status IN ('paid','reversed')`,
      )
      .run(payment, payment);
    const redemptions = this.db
      .prepare(
        `SELECT kind,plan_id,boost_redemptions.expires_at AS expiry,status FROM boost_redemptions JOIN billing_orders ON order_id=billing_orders.id WHERE payment_id=? AND boost_redemptions.expires_at>?`,
      )
      .all(payment, Date.now());
    for (const { kind, plan_id, expiry, status } of redemptions) {
      if (status === 'reversed')
        this.db
          .prepare(
            'DELETE FROM plan_boosts WHERE kind=? AND plan_id=? AND expires_at=?',
          )
          .run(kind!, plan_id!, expiry!);
      else
        this.db
          .prepare('INSERT OR IGNORE INTO plan_boosts VALUES (?,?,?)')
          .run(kind!, plan_id!, expiry!);
    }
  }

  async webhook(raw: Buffer, signature: string) {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || !paywallEnabled()) throw new NotFoundException();
    if (
      !/^[a-f0-9]{64}$/i.test(signature) ||
      !timingSafeEqual(
        Buffer.from(signature, 'hex'),
        createHmac('sha256', secret).update(raw).digest(),
      )
    )
      throw new ForbiddenException();
    let data;
    try {
      data = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new BadRequestException();
    }
    const event = data?.event;
    if (typeof event !== 'string') throw new BadRequestException();
    if (event.startsWith('payment_link.')) {
      const link = data.payload?.payment_link?.entity;
      if (typeof link?.id !== 'string') throw new BadRequestException();
      const order = this.db
        .prepare(
          "SELECT * FROM billing_orders WHERE provider_id=? AND status IN ('pending','closed')",
        )
        .get(link.id) as Order | undefined;
      if (order) await this.reconcile(order);
      return;
    }
    const states = new Map([
      ['refund.processed', 'refunded'],
      ['payment.dispute.created', 'disputed'],
      ['payment.dispute.under_review', 'disputed'],
      ['payment.dispute.action_required', 'disputed'],
      ['payment.dispute.lost', 'lost'],
      ['payment.dispute.won', 'won'],
      ['payment.dispute.closed', 'disputed'],
    ]);
    const state = states.get(event);
    if (!state) return;
    const entity =
      state === 'refunded'
        ? data.payload?.refund?.entity
        : data.payload?.dispute?.entity;
    if (
      typeof entity?.id !== 'string' ||
      typeof entity.payment_id !== 'string' ||
      !Number.isSafeInteger(data.created_at)
    )
      throw new BadRequestException();
    withScheduleWrite(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO payment_events VALUES(?,?,?,?) ON CONFLICT(entity) DO UPDATE SET state=excluded.state,created=excluded.created WHERE payment_events.state='disputed' AND (excluded.created>=payment_events.created OR excluded.state IN ('won','lost'))`,
        )
        .run(entity.id, entity.payment_id, state, data.created_at);
      this.applyEvents(entity.payment_id);
    });
  }

  purchases(userId: string) {
    return {
      ...magnetAccessPeriod(this.db, userId),
      purchases: this.db
        .prepare(
          `
        SELECT id, product, currency, amount,
               COALESCE(paid_at, access_until - ?) AS purchasedAt,
               access_until AS validUntil,
               consumed_at AS usedAt
          FROM billing_orders
         WHERE user_id = ? AND status = 'paid'
         ORDER BY COALESCE(purchasedAt, expires_at) DESC, rowid DESC
      `,
        )
        .all(magnetPassDuration, userId),
    };
  }

  private boostAllowed(userId: string) {
    return (
      !paywallEnabled() ||
      trialUntil(this.db, userId) > Date.now() ||
      !!this.boostCredit(userId)
    );
  }

  private boostCredit(userId: string) {
    return this.db
      .prepare(
        `
      SELECT id FROM billing_orders
      WHERE user_id = ? AND product = 'boost' AND status = 'paid' AND consumed_at IS NULL
      ORDER BY rowid LIMIT 1
    `,
      )
      .get(userId)?.id as string | undefined;
  }

  consumeBoost(userId: string, now: number) {
    if (!paywallEnabled() || trialUntil(this.db, userId) > now) return;
    const credit = this.boostCredit(userId);
    if (!credit) throw new HttpException('Purchase a Boost to continue.', 402);
    this.db
      .prepare('UPDATE billing_orders SET consumed_at = ? WHERE id = ?')
      .run(now, credit);
    return credit;
  }

  private allowed(userId: string, product: Product) {
    return product === 'magnet'
      ? magnetAccess(this.db, userId)
      : this.boostAllowed(userId);
  }

  private pending(userId: string, product: Product) {
    return this.db
      .prepare(
        `
      SELECT * FROM billing_orders WHERE user_id = ? AND product = ? AND status = 'pending'
    `,
      )
      .get(userId, product) as Order | undefined;
  }

  private async gateway<T>(path: string, body?: object): Promise<T> {
    const credentials = Buffer.from(
      `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`,
    ).toString('base64');
    try {
      const response = await fetch(
        `https://api.razorpay.com/v1/payment_links${path}`,
        {
          method: body ? 'POST' : 'GET',
          headers: {
            Authorization: `Basic ${credentials}`,
            'Content-Type': 'application/json',
          },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(7000),
        },
      );
      if (response.ok) return (await response.json()) as T;
    } catch {
      // Keep provider errors and credentials out of client responses.
    }
    throw new ServiceUnavailableException(
      'Payment checkout is temporarily unavailable.',
    );
  }

  private validateLink(order: Order, link: PaymentLink) {
    if (
      !/^plink_[a-zA-Z0-9]+$/.test(link.id) ||
      (order.provider_id && link.id !== order.provider_id) ||
      link.reference_id !== order.id ||
      link.amount !== order.amount ||
      link.currency !== order.currency
    )
      throw new ServiceUnavailableException(
        'Unable to verify the payment link.',
      );
    const url = URL.parse(link.short_url);
    if (
      !url ||
      !['https://rzp.io', 'https://razorpay.com'].includes(url.origin)
    )
      throw new ServiceUnavailableException(
        'Unable to verify the checkout URL.',
      );
  }

  private async reconcile(order: Order) {
    if (!order.provider_id) return;
    const link = await this.gateway<PaymentLink>(`/${order.provider_id}`);
    this.validateLink(order, link);
    const captured = link.payments?.find(
      (payment) =>
        payment.status === 'captured' && payment.amount === order.amount,
    );
    if (
      link.status === 'paid' &&
      link.amount_paid === order.amount &&
      captured
    ) {
      const paidAt = captured.created_at * 1000;
      if (!Number.isSafeInteger(paidAt) || paidAt <= 0 || paidAt > Date.now())
        throw new ServiceUnavailableException(
          'Unable to verify the payment date.',
        );
      withScheduleWrite(this.db, () => {
        this.db
          .prepare(
            `
        UPDATE billing_orders SET status = 'paid', paid_at = ?, access_until = ?,payment_id=?
        WHERE id = ? AND status IN ('pending','closed')
      `,
          )
          .run(
            paidAt,
            order.product === 'magnet' ? paidAt + magnetPassDuration : null,
            captured.payment_id ?? null,
            order.id,
          );
        if (captured.payment_id) this.applyEvents(captured.payment_id);
      });
    } else if (link.status === 'cancelled' || link.status === 'expired') {
      this.db
        .prepare(
          "UPDATE billing_orders SET status = 'closed' WHERE id = ? AND status = 'pending'",
        )
        .run(order.id);
    }
  }

  async offer(userId: string, product: Product) {
    if (!paywallEnabled() || (product === 'magnet' && !magnetEnabled()))
      return undefined;
    const pending = this.pending(userId, product);
    if (pending?.provider_id) await this.reconcile(pending);
    const open = this.pending(userId, product);
    return {
      paymentRequired: !this.allowed(userId, product),
      usdAmount: products[product],
      inrAmount: inrAmount(product),
      pendingCurrency: open?.checkout_url ? open.currency : null,
    };
  }

  async checkout(userId: string, product: Product, currency: Currency) {
    if (!paywallEnabled() || (product === 'magnet' && !magnetEnabled()))
      throw new NotFoundException('Checkout is disabled.');
    const existing = this.pending(userId, product);
    if (existing?.provider_id) await this.reconcile(existing);
    const order = withScheduleWrite(this.db, () => {
      if (this.allowed(userId, product)) return null;
      const pending = this.pending(userId, product);
      if (pending?.checkout_url) return pending;
      if (pending && pending.expires_at > Date.now())
        throw new ConflictException(
          'Checkout is being prepared. Try again shortly.',
        );
      if (pending)
        this.db
          .prepare("UPDATE billing_orders SET status = 'closed' WHERE id = ?")
          .run(pending.id);
      const amount =
        currency === 'USD' ? products[product] : inrAmount(product);
      const expires = Math.floor((Date.now() + 20 * 60_000) / 1000);
      return this.db
        .prepare(
          `
        INSERT INTO billing_orders (id, user_id, product, currency, amount, expires_at)
        VALUES (?, ?, ?, ?, ?, ?) RETURNING *
      `,
        )
        .get(
          randomUUID(),
          userId,
          product,
          currency,
          amount,
          expires * 1000,
        ) as Order;
    });
    if (!order) return { checkoutUrl: null };
    if (order.checkout_url) return { checkoutUrl: order.checkout_url };

    try {
      const callback = new URL(
        '/',
        process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173',
      );
      callback.searchParams.set('checkout', order.id);
      const link = await this.gateway<PaymentLink>('', {
        reference_id: order.id,
        amount: order.amount,
        currency: order.currency,
        description:
          product === 'boost'
            ? 'Earth · 1 Boost'
            : 'Earth · Magnet mode, 30 days',
        accept_partial: false,
        expire_by: Math.floor(order.expires_at / 1000),
        notify: { sms: false, email: false },
        callback_url: callback.toString(),
        callback_method: 'get',
      });
      this.validateLink(order, link);
      this.db
        .prepare(
          "UPDATE billing_orders SET provider_id = ?, checkout_url = CASE WHEN EXISTS(SELECT 1 FROM users WHERE users.id=billing_orders.user_id AND email NOT LIKE '%@deleted.invalid') THEN ? END WHERE id = ?",
        )
        .run(link.id, link.short_url, order.id);
      if (!this.pending(userId, product)?.checkout_url)
        throw new ConflictException('Checkout is no longer available.');
      return { checkoutUrl: link.short_url };
    } catch (error) {
      // No checkout URL has been released to a customer for this order.
      this.db
        .prepare(
          "UPDATE billing_orders SET status = 'closed' WHERE id = ? AND provider_id IS NULL",
        )
        .run(order.id);
      throw error;
    }
  }

  async confirm(userId: string, id: string) {
    if (!paywallEnabled()) return { disabled: true };
    const find = () =>
      this.db
        .prepare('SELECT * FROM billing_orders WHERE id = ? AND user_id = ?')
        .get(id, userId) as Order | undefined;
    const order = find();
    if (!order) throw new NotFoundException('Checkout not found.');
    if (order.status === 'pending') await this.reconcile(order);
    const status = find()?.status;
    return {
      status: status === 'paid' || status === 'pending' ? status : 'closed',
      product: order.product,
    };
  }
}
