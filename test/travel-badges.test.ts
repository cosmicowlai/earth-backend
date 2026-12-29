import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  badgesForCompletedTrips,
  travelBadges,
} from '../src/community/travel-badges';

test('badges unlock at completed-trip milestones and accumulate without premature awards', () => {
  assert.deepEqual(badgesForCompletedTrips(0), []);
  assert.deepEqual(
    badgesForCompletedTrips(1).map((b) => b.id),
    ['first-stamp'],
  );
  assert.deepEqual(
    badgesForCompletedTrips(2).map((b) => b.id),
    ['first-stamp'],
  );
  assert.deepEqual(
    badgesForCompletedTrips(3).map((b) => b.id),
    ['first-stamp', 'detour-darling'],
  );
  assert.equal(badgesForCompletedTrips(4).length, 2);
  assert.equal(badgesForCompletedTrips(5).at(-1)?.name, 'Miles & Mischief');
  assert.equal(badgesForCompletedTrips(10).length, 3);
  assert.equal(travelBadges.length, 5);
  assert.equal(new Set(travelBadges.map((badge) => badge.name)).size, 5);
  assert.equal(badgesForCompletedTrips(25).at(-1)?.name, 'Nomad Pro');
  assert.deepEqual(badgesForCompletedTrips(50), [...travelBadges]);
});
