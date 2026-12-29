# Production operations

Run one API process per persistent local SQLite volume. The optional PostGIS index does not replicate accounts, media, messages or payments. Avoid ephemeral storage, shared network drives and multiple API replicas. Scale this deployment vertically until the primary store, locks and throttle counters have been migrated to shared services.

## Release and rollback

1. Run Node 24, npm ci, npm run typecheck, npm run lint, npm test and npm run build in both checkouts. Run npm run test:e2e in the backend with the frontend alongside. GitHub Actions runs per-repository checks. Set EARTH_FRONTEND_REPOSITORY to owner/repository for the browser matrix and supply a read-only EARTH_FRONTEND_READ_TOKEN for a private frontend.
2. Use an absolute TRIPS_DATABASE_PATH on an encrypted, backed-up volume. After provisioning, set EARTH_REQUIRE_EXISTING_DB=true so a missing database prevents startup. Keep the auth secrets stable. Configure NODE_ENV=production, HTTPS, the exact same browser origin for FRONTEND_ORIGIN and BETTER_AUTH_URL, trusted proxy addresses and real email and SMS credentials. Test delivery to controlled accounts before launch.
3. Drain writes and take a verified snapshot before starting the new server. Startup applies schema updates. Keep the previous application artifacts and an off-host copy of the snapshot. Start with npm start and route traffic only after GET /api/health/ready succeeds. GET /api/health/live checks process liveness. Serve the matching frontend dist on the same origin, proxy /api unchanged and disable caching of API responses and index.html. Retain previous hashed assets through rollout.
4. On failure, stop traffic and preserve a fresh snapshot of the failing state. Restore the pre-release snapshot to a new path and point the previous server and frontend release at it. Reconcile post-snapshot writes and provider captures before reopening traffic. Check readiness, login, a published plan, messages and purchase history.

## Backup and monitoring

Run the following in the backend working directory with the service account. Use new paths for every run. The SQLite online backup includes committed WAL data and verifies integrity, foreign keys and application tables. Snapshots contain personal data and need the same protections as the live volume.

```sh
npm run db:snapshot -- backup /srv/earth/trips.sqlite /mnt/backup/earth-20261229.sqlite
npm run db:snapshot -- restore /mnt/backup/earth-20261229.sqlite /srv/restore/check-20261229.sqlite
```

Schedule scripts/backup.sh with the deployment scheduler. Set BACKUP_DIR to a protected off-host mount and TRIPS_DATABASE_PATH to the live file. Monitor its exit code and snapshot freshness. Configure retention on the backup store and practice a restore on a separate volume periodically.

Feed a recent interval of JSON service logs into node scripts/monitor.mjs with FRONTEND_ORIGIN exported. Alert on nonzero exit, missing probes, volume pressure, failed snapshot jobs and persistent reconciliation warnings. The monitor checks readiness, logged errors, 5xx responses and slow request proportion. Tune thresholds to measured traffic. Test with synthetic data on production-sized staging hardware before raising capacity.

## Billing

Keep PAYWALL_ENABLED=false until provider testing succeeds. Set RAZORPAY_WEBHOOK_SECRET independently from the API credentials. Register POST /api/billing/webhook for payment_link.paid, payment_link.expired, payment_link.cancelled, refund.processed and payment.dispute events. Preserve the raw body and X-Razorpay-Signature. Signature validation follows the [Razorpay webhook guide](https://razorpay.com/docs/webhooks/validate-test/).

A pending checkout is checked in the background every 30 seconds in batches of 20 with at least a minute between attempts per order. For a manual pass run npm run billing:reconcile with production configuration. The worker attempts cancellation of unpaid links after account deletion. Check late captures against deleted accounts in the provider dashboard and issue any required refund there. Reconcile older purchases lacking a stored provider payment ID manually. Any processed refund, including partial refunds, suspends the whole entitlement. Lost disputes keep it suspended. Won disputes restore eligibility for the remaining validity period. Confirm these business rules before enabling the paywall.

## Calendar and retries

Catalog cities use destination time. Unknown free-form destinations use UTC. A timed Quickie closes after its start minute. Two timed activities with distinct start times may share a date. An activity without a time reserves the whole day. Undated activities remain flexible until scheduled. Publication keys are retained for seven days. Reuse the same Idempotency-Key for retries of the same payload.
