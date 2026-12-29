import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { User } from '../community/auth.service';
import type { CommunityService } from '../community/community.service';

export async function demoPhoto(
  db: DatabaseSync,
  community: CommunityService,
  owner: User,
  filename: string,
) {
  const key = `demo-media:${owner.id}:${filename}`;
  const cached = db
    .prepare(
      "SELECT entity_id FROM demo_seed_records JOIN photos ON entity_id = '/api/media/' || photos.id WHERE key = ? AND photos.user_id = ?",
    )
    .get(key, owner.id) as { entity_id: string } | undefined;
  if (cached) return cached.entity_id;

  const buffer = await readFile(
    resolve(__dirname, '../../images/demo', filename),
  );
  const { url } = await community.upload(owner, { buffer });
  db.prepare(
    'INSERT INTO demo_seed_records VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET entity_id = excluded.entity_id',
  ).run(key, url);
  return url;
}

export async function seedDemoAvatar(
  db: DatabaseSync,
  community: CommunityService,
  user: User,
  filename: string,
  legacyAvatar?: string,
) {
  const saved = db
    .prepare('SELECT avatar_url FROM profiles WHERE user_id = ?')
    .get(user.id) as { avatar_url: string | null } | undefined;
  if (saved?.avatar_url && saved.avatar_url !== legacyAvatar) return;
  const avatar = await demoPhoto(db, community, user, filename);
  db.prepare(
    'INSERT INTO profiles (user_id, avatar_url) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET avatar_url = excluded.avatar_url WHERE profiles.avatar_url IS NULL OR profiles.avatar_url = ?',
  ).run(user.id, avatar, legacyAvatar ?? null);
}
