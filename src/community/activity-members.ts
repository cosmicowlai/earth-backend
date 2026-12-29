import type { DatabaseSync } from 'node:sqlite';
import { digest } from './auth.service';

export function groupActivities(
  db: DatabaseSync,
  filter: { id?: string; viewer?: string },
) {
  return db
    .prepare(
      `
    SELECT trips.id, trip_owners.user_id AS host, json_extract(details, '$.title') AS title, 'trip' AS kind,
      json_extract(details, '$.photos[0]') AS photoUrl
    FROM trips JOIN trip_owners ON trip_owners.trip_id = trips.id
    WHERE (json_extract(details, '$.groupSize') > 2 OR EXISTS (
      SELECT 1 FROM archived_group_chats WHERE thread_id = trips.id AND user_id = :viewer
    ))
      AND (:id IS NULL OR trips.id = :id)
      AND (:viewer IS NULL OR trip_owners.user_id = :viewer OR EXISTS (
        SELECT 1 FROM travel_requests WHERE trip_id = trips.id AND user_id = :viewer AND status = 'accepted'
      ) OR EXISTS (
        SELECT 1 FROM archived_group_chats WHERE thread_id = trips.id AND user_id = :viewer
      ))
    UNION ALL
    SELECT id, publisher_id, title, 'quickie', json_extract(photos, '$[0]')
    FROM quickies WHERE ((publisher_type = 'individual' AND group_size > 2) OR EXISTS (
      SELECT 1 FROM archived_group_chats WHERE thread_id = quickies.id AND user_id = :viewer
    ))
      AND (:id IS NULL OR quickies.id = :id)
      AND (:viewer IS NULL OR publisher_id = :viewer OR EXISTS (
        SELECT 1 FROM quickie_members WHERE activity_id = quickies.id AND user_id = :viewer
      ) OR EXISTS (
        SELECT 1 FROM archived_group_chats WHERE thread_id = quickies.id AND user_id = :viewer
      ))
  `,
    )
    .all({ id: filter.id ?? null, viewer: filter.viewer ?? null }) as {
    id: string;
    host: string;
    title: string;
    kind: 'trip' | 'quickie';
    photoUrl: string | null;
  }[];
}

export function groupMembers(
  db: DatabaseSync,
  activity: ReturnType<typeof groupActivities>[number],
) {
  const { id, host, kind } = activity;
  const members = db
    .prepare(
      kind === 'trip'
        ? "SELECT user_id FROM travel_requests WHERE trip_id = ? AND status = 'accepted'"
        : 'SELECT user_id FROM quickie_members WHERE activity_id = ?',
    )
    .all(id) as { user_id: string }[];
  const participant =
    kind === 'trip'
      ? db.prepare(
          'SELECT 1 FROM participants WHERE trip_id = ? AND traveler_key = ?',
        )
      : null;
  return [
    host,
    ...members
      .map(({ user_id }) => user_id)
      .filter(
        (userId) =>
          userId !== host &&
          (!participant || participant.get(id, digest(userId))),
      ),
  ];
}

export function shareGroup(db: DatabaseSync, a: string, b: string) {
  // Profiles can also be instantiated before the activity services in isolation.
  const tables = db
    .prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('trip_owners', 'travel_requests', 'quickies', 'quickie_members')",
    )
    .get() as { n: number };
  return (
    tables.n === 4 &&
    groupActivities(db, { viewer: a }).some((activity) => {
      const members = groupMembers(db, activity);
      return members.includes(a) && members.includes(b);
    })
  );
}
