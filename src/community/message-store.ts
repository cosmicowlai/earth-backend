import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseSync } from 'node:sqlite';
import { readReceipt } from './settings';

export const reactions = ['❤️', '👍', '😂', '😮', '😢', '🙏'] as const;
export type MessageAction =
  | { action: 'react'; reaction?: (typeof reactions)[number] | null }
  | { action: 'unsend' | 'delete-for-you' };

type MessageTable =
  'messages' | 'direct_messages' | 'quickie_messages' | 'group_messages';
type ReadTable =
  'thread_reads' | 'direct_reads' | 'quickie_reads' | 'group_reads';

export class MessageStore {
  private readonly state: string;

  constructor(
    private readonly db: DatabaseSync,
    private readonly table: MessageTable,
    private readonly reads: ReadTable,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${table}_delivered (
      message_id INTEGER NOT NULL REFERENCES ${table}(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(message_id,user_id))`);
    this.state = `${table}_viewer_state`;
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some(({ name }) => name === 'reply_to_id'))
      db.exec(`ALTER TABLE ${table} ADD COLUMN reply_to_id INTEGER`);
    if (!columns.some(({ name }) => name === 'client_message_id'))
      db.exec(`ALTER TABLE ${table} ADD COLUMN client_message_id TEXT`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_client_message
      ON ${table}(thread_id, sender_id, client_message_id)
      WHERE client_message_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ${table}_by_thread ON ${table}(thread_id, id);
    CREATE TABLE IF NOT EXISTS ${this.state} (
      message_id INTEGER NOT NULL REFERENCES ${table}(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id),
      reaction TEXT,
      hidden INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(message_id, user_id)
    )`);
  }

  private visible(alias: 'message' | 'original') {
    const recipient =
      this.table === 'group_messages'
        ? `json_extract(${alias}.text, '$.keys."' || :viewer || '"') IS NOT NULL
           AND ${alias}.id <= coalesce(
             (SELECT last_message_id FROM archived_group_chats WHERE thread_id = :thread AND user_id = :viewer),
             ${alias}.id
           ) AND `
        : '';
    return `${recipient}NOT EXISTS (SELECT 1 FROM ${this.state} WHERE message_id = ${alias}.id AND user_id = :viewer AND hidden = 1)`;
  }

  private text(alias: 'message' | 'original' | 'latest') {
    if (this.table !== 'group_messages') return `${alias}.text`;
    return `CASE
      WHEN json_extract(${alias}.text, '$.plaintext') = 1 THEN json_extract(${alias}.text, '$.payload')
      WHEN ${alias}.id IS NOT NULL THEN 'e2ee:group:v1:' || json_array(
      json_extract(${alias}.text, '$.payload'),
      json_extract(${alias}.text, '$.keys."' || :viewer || '"')
    ) END`;
  }

  summary(thread: string, viewer: string) {
    const { id, text, created_at, messageCount, unread } = this.db
      .prepare(
        `SELECT latest.id, ${this.text('latest')} AS text, latest.created_at, counts.*
        FROM (
          SELECT count(*) AS messageCount,
            count(*) FILTER (WHERE sender_id != :viewer AND id > coalesce(
              (SELECT last_message FROM ${this.reads} WHERE thread_id = :thread AND user_id = :viewer), 0
            ) AND NOT EXISTS (SELECT 1 FROM ${this.table}_delivered d WHERE d.message_id=message.id AND d.user_id=:viewer)) AS unread
          FROM ${this.table} message
          WHERE message.thread_id = :thread AND ${this.visible('message')}
        ) counts
        LEFT JOIN ${this.table} latest ON latest.id = (
          SELECT message.id FROM ${this.table} message
          WHERE message.thread_id = :thread AND ${this.visible('message')}
          ORDER BY message.id DESC LIMIT 1
        )`,
      )
      .get({ thread, viewer }) as {
      id: number | null;
      text: string | null;
      created_at: string | null;
      messageCount: number;
      unread: number;
    };
    return {
      last: id === null ? null : { id, text, created_at },
      messageCount,
      unread,
    };
  }

  read(
    thread: string,
    viewer: string,
    other?: string,
    withRequest = false,
    before?: number,
  ) {
    const rows = this.list(thread, viewer, withRequest && !before, before);
    // The pinned request occupies the first slot and is outside the history cursor.
    const pinned =
      withRequest && !before
        ? rows.find((m) => m.kind === 'request')
        : undefined;
    const timeline = rows.filter((m) => m !== pinned);
    const hasOlder = rows.length > 200;
    if (hasOlder) timeline.shift();
    const messages = pinned ? [pinned, ...timeline] : timeline;
    const history = hasOlder ? [{ thread, before: timeline[0]!.id }] : [];
    const watermark = Number(
      this.db
        .prepare(
          `SELECT last_message FROM ${this.reads} WHERE thread_id=? AND user_id=?`,
        )
        .get(thread, viewer)?.last_message ?? 0,
    );
    if (messages.some((m) => m.id > watermark)) {
      const ids = JSON.stringify(messages.map((m) => m.id));
      this.db
        .prepare(
          `INSERT OR IGNORE INTO ${this.table}_delivered(message_id,user_id) SELECT value,? FROM json_each(?)`,
        )
        .run(viewer, ids);
      // Advance only across a contiguous delivered prefix. Compact individual receipts once the gap closes.
      const gap = this.db
        .prepare(
          `SELECT min(message.id) AS id FROM ${this.table} message
        WHERE thread_id=:thread AND sender_id!=:viewer AND ${this.visible('message')}
        AND message.id>coalesce((SELECT last_message FROM ${this.reads} WHERE thread_id=:thread AND user_id=:viewer),0)
        AND NOT EXISTS (SELECT 1 FROM ${this.table}_delivered d WHERE d.message_id=message.id AND d.user_id=:viewer)`,
        )
        .get({ thread, viewer })?.id;
      if (!gap) {
        this.db
          .prepare(
            `INSERT INTO ${this.reads} (thread_id,user_id,last_message)
          SELECT ?,?,coalesce(max(id),0) FROM ${this.table} WHERE thread_id=?
          ON CONFLICT(thread_id,user_id) DO UPDATE SET last_message=excluded.last_message WHERE excluded.last_message>last_message`,
          )
          .run(thread, viewer, thread);
        this.db
          .prepare(
            `DELETE FROM ${this.table}_delivered WHERE user_id=? AND message_id IN (SELECT id FROM ${this.table} WHERE thread_id=?)`,
          )
          .run(viewer, thread);
      }
    }
    if (!other) return { messages, history, otherLastReadMessageId: 0 };
    const receipt = this.db
      .prepare(
        `SELECT last_message FROM ${this.reads} WHERE thread_id = ? AND user_id = ?`,
      )
      .get(thread, other) as { last_message: number } | undefined;
    return {
      messages,
      history,
      otherLastReadMessageId: readReceipt(
        this.db,
        viewer,
        other,
        receipt?.last_message ?? 0,
      ),
    };
  }

  private list(
    thread: string,
    viewer: string,
    withRequest: boolean,
    before?: number,
  ) {
    const group = this.table === 'group_messages';
    const senderAvatar = group
      ? `CASE WHEN sender.id = :viewer OR coalesce(json_extract(sender.preferences, '$.profilePicture'), 1) = 1
          THEN profiles.avatar_url END AS senderAvatarUrl,`
      : '';
    const request = withRequest
      ? `CASE WHEN message.id = (
        SELECT min(id) FROM ${this.table} WHERE thread_id = :thread
        AND kind = 'request'
      ) THEN 0 ELSE 1 END, `
      : '';
    const rows = this.db
      .prepare(
        `SELECT message.id, message.sender_id AS senderId, sender.name AS senderName,
        ${senderAvatar}
        ${this.text('message')} AS text, message.kind AS kind, message.created_at AS createdAt,
        CASE WHEN message.sender_id = :viewer THEN message.client_message_id END AS clientMessageId,
        message.reply_to_id AS replyId, ${this.text('original')} AS replyText, author.name AS replySender, original.sender_id AS replySenderId,
        (SELECT json_group_array(json_object('emoji', reaction, 'mine', user_id = :viewer))
         FROM ${this.state} WHERE message_id = message.id AND reaction IS NOT NULL) AS reactions
      FROM ${this.table} message
      JOIN users sender ON sender.id = message.sender_id
      ${group ? 'LEFT JOIN profiles ON profiles.user_id = sender.id' : ''}
      LEFT JOIN ${this.table} original ON original.id = message.reply_to_id
        AND original.thread_id = message.thread_id AND ${this.visible('original')}
      LEFT JOIN users author ON author.id = original.sender_id
      WHERE message.thread_id = :thread AND ${this.visible('message')}
      AND message.id < :before ORDER BY ${request}message.id DESC LIMIT 201`,
      )
      .all({ thread, viewer, before: before ?? Number.MAX_SAFE_INTEGER }) as {
      id: number;
      senderId: string;
      senderName: string;
      senderAvatarUrl?: string | null;
      text: string;
      kind: string;
      createdAt: string;
      clientMessageId: string | null;
      replyId: number | null;
      replyText: string | null;
      replySender: string | null;
      replySenderId: string | null;
      reactions: string;
    }[];
    return rows
      .sort((a, b) => a.id - b.id)
      .map(
        ({
          replyId,
          replyText,
          replySender,
          replySenderId,
          reactions,
          ...message
        }) => ({
          ...message,
          reply:
            replyId === null
              ? null
              : {
                  id: replyId,
                  text: replyText,
                  senderName: replySender,
                  senderId: replySenderId,
                },
          reactions: JSON.parse(reactions) as { emoji: string; mine: 0 | 1 }[],
        }),
      );
  }

  add(
    thread: string,
    viewer: string,
    text: string,
    kind = 'text',
    replyTo?: number,
    clientMessageId?: string,
  ) {
    if (
      clientMessageId &&
      this.db
        .prepare(
          `SELECT 1 FROM ${this.table}
           WHERE thread_id = ? AND sender_id = ? AND client_message_id = ?`,
        )
        .get(thread, viewer, clientMessageId)
    )
      return;
    const ignoreDuplicate = `ON CONFLICT(thread_id, sender_id, client_message_id)
      WHERE client_message_id IS NOT NULL DO NOTHING`;
    if (replyTo != null) this.find(thread, viewer, replyTo);
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ${this.table} (thread_id, sender_id, text, created_at, kind, reply_to_id, client_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?) ${ignoreDuplicate}`,
      )
      .run(
        thread,
        viewer,
        text,
        createdAt,
        kind,
        replyTo ?? null,
        clientMessageId ?? null,
      );
  }

  private find(thread: string, viewer: string, id: number) {
    const message = this.db
      .prepare(
        `SELECT sender_id, message.kind AS kind FROM ${this.table} message
       WHERE message.thread_id = :thread AND message.id = :id AND ${this.visible('message')}`,
      )
      .get({ thread, viewer, id });
    if (!message) throw new NotFoundException('Message not found.');
    return message;
  }

  change(thread: string, viewer: string, id: number, input: MessageAction) {
    const message = this.find(thread, viewer, id);
    switch (input.action) {
      case 'unsend':
        if (message.sender_id !== viewer || message.kind !== 'text')
          throw new ForbiddenException(
            'Only your own chat messages can be unsent.',
          );
        this.db
          .prepare(`DELETE FROM ${this.table} WHERE id = ? AND thread_id = ?`)
          .run(id, thread);
        break;
      case 'delete-for-you':
        this.db
          .prepare(
            `INSERT INTO ${this.state} (message_id, user_id, hidden) VALUES (?, ?, 1)
           ON CONFLICT(message_id, user_id) DO UPDATE SET hidden = 1`,
          )
          .run(id, viewer);
        break;
      case 'react':
        if (
          input.reaction !== null &&
          !reactions.some((emoji) => emoji === input.reaction)
        )
          throw new BadRequestException('Choose a reaction.');
        this.db
          .prepare(
            `INSERT INTO ${this.state} (message_id, user_id, reaction) VALUES (?, ?, ?)
           ON CONFLICT(message_id, user_id) DO UPDATE SET reaction = excluded.reaction`,
          )
          .run(id, viewer, input.reaction ?? null);
        break;
    }
    return { ok: true };
  }
}
