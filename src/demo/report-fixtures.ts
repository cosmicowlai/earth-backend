import type { DatabaseSync } from 'node:sqlite';
import { withScheduleWrite } from '../community/plan-schedule';
import {
  profileReportEvidence,
  publicReportTarget,
  queueReport,
  type ModerationKind,
  type ReportEvidence,
} from '../community/content-safety';

export function seedDemoReports(db: DatabaseSync) {
  const lookup = db.prepare(
    'SELECT entity_id FROM demo_seed_records WHERE key = ?',
  );
  const record = (key: string) =>
    lookup.get(key)?.entity_id as string | undefined;
  const remember = db.prepare('INSERT INTO demo_seed_records VALUES (?, ?)');
  function sampleReport(
    key: string,
    kind: ModerationKind,
    target: string,
    subject: string,
    reporter: string,
    reason: string,
    evidence: ReportEvidence,
  ) {
    const seedKey = `moderation-report:${key}`;
    if (record(seedKey) || subject === reporter) return;
    const find = db.prepare(
      'SELECT id FROM pending_reports WHERE kind = ? AND target_id = ? AND subject_id = ? AND reporter_id = ?',
    );
    const params = [kind, target, subject, reporter] as const;
    if (find.get(...params)) return;
    queueReport(db, ...params, reason, evidence);
    remember.run(seedKey, String(find.get(...params)!.id));
  }

  withScheduleWrite(db, () => {
    const noor = record('user:noor');
    const lina = record('user:lina');
    const mila = record('user:mila');
    const noah = record('user:noah');
    const maya = record('user:maya');
    if (!noor || !lina || !mila || !noah || !maya) return;
    sampleReport(
      'profile',
      'profiles',
      noor,
      noor,
      lina,
      'Impersonation: Demo only. The reporter wants the profile checked for a duplicate.',
      profileReportEvidence(db, noor),
    );
    const planId = record('trip:tanzania');
    const plan = planId && publicReportTarget(db, 'trips', planId);
    if (planId && plan) {
      sampleReport(
        'plan-lina',
        'trips',
        planId,
        plan.publisher,
        lina,
        'Unsafe behavior: Demo only. Please review the operator details.',
        plan.evidence,
      );
      sampleReport(
        'plan-mila',
        'trips',
        planId,
        plan.publisher,
        mila,
        'Spam or scam: Demo only. Please review the booking information.',
        plan.evidence,
      );
    }

    const directId = record('privacy-direct:waterfront');
    const message =
      directId &&
      db
        .prepare(
          "SELECT id, text FROM direct_messages WHERE thread_id = ? AND sender_id = ? AND kind = 'text' ORDER BY id LIMIT 1",
        )
        .get(directId, mila);
    if (message && typeof message.text === 'string') {
      sampleReport(
        'chat',
        'direct_messages',
        `${directId}/${message.id}`,
        mila,
        noah,
        'Harassment or bullying: Demo only. This message is included to test chat moderation.',
        { title: 'Reported chat message', text: message.text },
      );
    }

    const review = db
      .prepare(
        `
      SELECT review.id FROM profile_reviews review
      JOIN demo_seed_records fixture ON fixture.entity_id = review.id
      WHERE fixture.key LIKE 'history-review:%' AND author_id NOT IN (?, ?, ?, ?)
      ORDER BY fixture.key LIMIT 1
    `,
      )
      .get(maya, lina, noor, mila);
    if (review) {
      const id = String(review.id);
      const target = publicReportTarget(db, 'reviews', id);
      if (target)
        sampleReport(
          'review',
          'reviews',
          id,
          target.publisher,
          lina,
          'Inappropriate content: Demo only. Please review the language in this sample.',
          target.evidence,
        );
    }
  });
}
