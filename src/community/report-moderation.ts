import { removeOwnedAttachments } from './photos';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseSync } from 'node:sqlite';
import {
  chatReportKinds,
  removePlanContent,
  type ModerationKind,
  type ReportEvidence,
} from './content-safety';

export const moderationActions = ['ban', 'remove', 'warn', 'none'] as const;
export type ModerationAction = (typeof moderationActions)[number];

type PendingReport = {
  id: string;
  kind: ModerationKind;
  targetId: string;
  subjectId: string;
  subjectName: string;
  reporterId: string;
  reporterName: string;
  reason: string;
  evidence: string;
  createdAt: string;
};

export function reportInbox(db: DatabaseSync, moderatorId: string) {
  const rows = db
    .prepare(
      `
    SELECT first_value(report.id) OVER (
      PARTITION BY kind, target_id, subject_id ORDER BY report.rowid
    ) AS id, kind, target_id AS targetId, subject_id AS subjectId,
      subject.name AS subjectName, reporter_id AS reporterId,
      reporter.name AS reporterName, reason, evidence, created_at AS createdAt
    FROM pending_reports report JOIN users subject ON subject.id = subject_id
    JOIN users reporter ON reporter.id = reporter_id
    WHERE subject_id <> ?
    ORDER BY (reason = 'Child safety concern' OR reason LIKE 'Child safety concern: %') DESC,
      created_at DESC, report.rowid DESC
  `,
    )
    .all(moderatorId) as PendingReport[];
  const groups = new Map<
    string,
    {
      id: string;
      kind: ModerationKind;
      subjectId: string;
      subjectName: string;
      createdAt: string;
      childSafety: boolean;
      reports: {
        reporterId: string;
        reporterName: string;
        reason: string;
        evidence: ReportEvidence;
      }[];
    }
  >();
  for (const row of rows) {
    const key = JSON.stringify([row.kind, row.targetId, row.subjectId]);
    const item = groups.get(key) ?? {
      id: row.id,
      kind: row.kind,
      subjectId: row.subjectId,
      subjectName: row.subjectName,
      createdAt: row.createdAt,
      childSafety: false,
      reports: [],
    };
    item.childSafety ||=
      row.reason === 'Child safety concern' ||
      row.reason.startsWith('Child safety concern: ');
    item.reports.push({
      reporterId: row.reporterId,
      reporterName: row.reporterName,
      reason: row.reason,
      evidence: JSON.parse(row.evidence),
    });
    groups.set(key, item);
  }
  return [...groups.values()];
}

const outcomes: Record<ModerationAction, string> = {
  ban: 'The account was banned from participating on Earth.',
  remove: 'The reported content was removed.',
  warn: 'Team Earth issued a warning. The account holder must follow the Community Rules.',
  none: 'Team Earth determined that no action was needed.',
};

function removeContent(
  db: DatabaseSync,
  kind: ModerationKind,
  id: string,
  subject: string,
) {
  if (kind === 'trips' || kind === 'quickies') {
    removePlanContent(db, kind, id);
  } else if (kind === 'reviews') {
    db.prepare(
      'DELETE FROM profile_reviews WHERE id = ? AND author_id = ?',
    ).run(id, subject);
  } else if (kind === 'profiles') {
    const profile = db
      .prepare('SELECT avatar_url, cover_url FROM profiles WHERE user_id = ?')
      .get(subject);
    if (profile)
      removeOwnedAttachments(db, subject, [
        profile.avatar_url,
        profile.cover_url,
      ]);
    db.prepare(
      "UPDATE profiles SET bio = '', interests = '[]', avatar_url = NULL, cover_url = NULL WHERE user_id = ?",
    ).run(subject);
    db.prepare("UPDATE users SET name = 'Earth traveler' WHERE id = ?").run(
      subject,
    );
  } else if (chatReportKinds.some((table) => table === kind)) {
    const [thread, message] = id.split('/');
    if (!thread) throw new BadRequestException('Chat content is unavailable.');
    if (message) {
      db.prepare(
        `DELETE FROM ${kind} WHERE thread_id = ? AND sender_id = ? AND id = ?`,
      ).run(thread, subject, Number(message));
    } else {
      db.prepare(
        `DELETE FROM ${kind} WHERE thread_id = ? AND sender_id = ? AND kind = 'text'`,
      ).run(thread, subject);
    }
  }
}

export function decideReport(
  db: DatabaseSync,
  id: string,
  moderatorId: string,
  action: ModerationAction,
  remarks = '',
) {
  db.exec('SAVEPOINT resolve_report');
  try {
    const report = db
      .prepare(
        `
      SELECT kind, target_id AS targetId, subject_id AS subjectId
      FROM pending_reports WHERE id = ? AND subject_id <> ?
    `,
      )
      .get(id, moderatorId) as
      Pick<PendingReport, 'kind' | 'targetId' | 'subjectId'> | undefined;
    if (!report) throw new NotFoundException('This report is no longer open.');
    const { kind, targetId, subjectId } = report;
    const now = new Date().toISOString();
    if (action === 'ban') {
      db.prepare(
        'INSERT INTO suspended_accounts VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING',
      ).run(subjectId, now);
      db.prepare('DELETE FROM magnet_locations WHERE user_id = ?').run(
        subjectId,
      );
      db.prepare('DELETE FROM magnet_pulls WHERE a = ? OR b = ?').run(
        subjectId,
        subjectId,
      );
    } else if (action === 'remove') {
      const evidence = db
        .prepare(
          `
        SELECT evidence FROM pending_reports WHERE kind = ? AND target_id = ? AND subject_id = ?
      `,
        )
        .all(kind, targetId, subjectId);
      removeOwnedAttachments(
        db,
        subjectId,
        evidence.flatMap(
          (row) =>
            (JSON.parse(String(row.evidence)) as ReportEvidence).photos ?? [],
        ),
      );
      removeContent(db, kind, targetId, subjectId);
    }
    const reporters = db
      .prepare(
        `
      DELETE FROM pending_reports WHERE kind = ? AND target_id = ? AND subject_id = ?
      RETURNING reporter_id AS reporterId
    `,
      )
      .all(kind, targetId, subjectId);
    db.prepare(
      'INSERT INTO report_actions VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, kind, targetId, subjectId, moderatorId, action, remarks, now);
    const legacyKind =
      kind === 'profiles'
        ? 'profile'
        : chatReportKinds.some((table) => table === kind)
          ? 'chat'
          : kind;
    if (legacyKind !== 'chat' || !targetId.includes('/')) {
      db.prepare(
        `
        INSERT INTO moderation_decisions VALUES (?, ?, ?, ?)
        ON CONFLICT(kind, target_id) DO UPDATE SET action = excluded.action, decided_at = excluded.decided_at
      `,
      ).run(legacyKind, targetId, action, now);
    }
    const content =
      kind === 'profiles'
        ? 'profile'
        : kind === 'reviews'
          ? 'review'
          : kind === 'trips' || kind === 'quickies'
            ? 'plan'
            : targetId.includes('/')
              ? 'chat message'
              : 'chat';
    const notify = db.prepare(`
      INSERT INTO verification_messages(request_id, user_id, text, created_at)
      SELECT ?, id, ?, ? FROM users WHERE id = ? AND email NOT LIKE '%@deleted.invalid'
    `);
    const outcome =
      outcomes[action] + (remarks ? `\n\nRemarks: ${remarks}` : '');
    notify.run(
      `report:${id}:${subjectId}`,
      `Team Earth reviewed a report about your ${content}. ${outcome}`,
      now,
      subjectId,
    );
    for (const { reporterId } of reporters) {
      notify.run(
        `report:${id}:${reporterId}`,
        `Team Earth reviewed your ${content} report. ${outcome}`,
        now,
        String(reporterId),
      );
    }
    db.exec('RELEASE resolve_report');
    return { ok: true };
  } catch (error) {
    db.exec('ROLLBACK TO resolve_report; RELEASE resolve_report');
    throw error;
  }
}
