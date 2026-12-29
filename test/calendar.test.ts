import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { localMinute } from '../src/community/calendar';
test('destination calendar handles midnight, DST and free-form fallback', () => {
  const now = Date.parse('2026-03-29T16:30:00Z');
  assert.equal(localMinute('Tokyo', now), '2026-03-30T01:30');
  assert.equal(localMinute('London, UK', now), '2026-03-29T17:30');
  assert.equal(localMinute('Unmapped', now), '2026-03-29T16:30');
});
