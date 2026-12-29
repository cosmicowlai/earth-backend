// Reads deployment logs on stdin. Emit a failing exit code for the monitoring runner.
import { createInterface } from 'node:readline';
let requests = 0,
  failures = 0,
  slow = 0,
  errors = 0;
for await (const line of createInterface({ input: process.stdin })) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    continue;
  }
  if (entry.level === 'error') errors++;
  const event = entry.message ?? entry;
  if (event.event !== 'http.request') continue;
  requests++;
  if (event.status >= 500) failures++;
  if (event.durationMs > 2000) slow++;
}
const ready = await fetch(
  new URL('/api/health/ready', process.env.FRONTEND_ORIGIN),
  { signal: AbortSignal.timeout(5000) },
)
  .then(async (r) => r.ok && (await r.json()).status === 'ready')
  .catch(() => false);
console.log(JSON.stringify({ ready, requests, failures, slow, errors }));
if (!ready || errors || failures || slow > requests * 0.05)
  process.exitCode = 1;
