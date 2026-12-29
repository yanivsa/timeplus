import { generateId } from './crypto';

type SessionMode = 'approved' | 'self' | 'parent_unlimited';

type SessionRow = {
  id: string;
  family_id: string;
  child_id: string;
  screen_time_request_id: string;
  source: string;
  allocated_seconds: number;
  remaining_seconds: number;
  status: 'running' | 'paused' | 'finished' | 'stopped';
  started_at: string;
  last_resumed_at: string | null;
  paused_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
  mode?: SessionMode;
};

const SELF_REVIEW_MARKER = 'child_self';

function isActiveSessionConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  return /UNIQUE constraint failed: screen_sessions\.child_id|idx_one_active_screen_session_per_child/i.test(message);
}

const ALLOWED_SELF_SOURCES = new Set([
  'playstation',
  'vr',
  'tv',
  'computer',
  'tablet',
  'phone',
  'youtube',
  'other',
]);

function remainingNow(row: SessionRow): number {
  if (row.mode === 'parent_unlimited') {
    const elapsed = row.status === 'running' && row.last_resumed_at
      ? Math.max(0, Math.floor((Date.now() - new Date(row.last_resumed_at).getTime()) / 1000)) : 0;
    return Math.min(0, row.remaining_seconds) - elapsed;
  }
  if (row.status !== 'running' || !row.last_resumed_at) return Math.max(0, row.remaining_seconds);
  const elapsed = Math.max(0, Math.floor((Date.now() - new Date(row.last_resumed_at).getTime()) / 1000));
  return Math.max(0, row.remaining_seconds - elapsed);
}

function elapsedNow(row: SessionRow, remaining: number): number {
  if (row.mode === 'parent_unlimited') return Math.max(0, -remaining);
  return Math.max(0, Math.min(row.allocated_seconds, row.allocated_seconds - remaining));
}

async function recordSelfUsage(
  db: D1Database,
  row: SessionRow,
  remaining: number
): Promise<{ spentMinutes: number; newBalance?: number }> {
  if ((row.mode || 'approved') !== 'self') return { spentMinutes: 0 };

  const usedSeconds = elapsedNow(row, remaining);
  if (usedSeconds <= 0) return { spentMinutes: 0 };

  // The wallet is minute-based. Any started minute counts as one minute.
  const requestedCharge = Math.max(1, Math.ceil(usedSeconds / 60));
  const now = new Date().toISOString();
  const usageLogId = generateId();
  const transactionId = generateId();

  // Keep the ledger entries and wallet mutation in one D1 batch transaction.
  // The UPDATE is deliberately last so every preceding SELECT sees the same
  // pre-charge balance. This prevents a simultaneous reward/manual adjustment
  // from being overwritten by a stale read-modify-write.
  await db.batch([
    db.prepare(
      `INSERT INTO screen_usage_logs
        (id,family_id,child_id,screen_time_request_id,source,minutes,reason,created_by,created_at)
       SELECT ?,?,?,NULL,?,MIN(?,MAX(0,available_minutes)),?,'child',?
       FROM children
       WHERE id=? AND family_id=? AND available_minutes>0`
    ).bind(
      usageLogId,
      row.family_id,
      row.child_id,
      row.source,
      requestedCharge,
      'דיווח עצמי באמצעות טיימר',
      now,
      row.child_id,
      row.family_id
    ),
    db.prepare(
      `INSERT INTO minute_transactions
        (id,family_id,child_id,type,amount,balance_after,reason,screen_usage_log_id,created_by,created_at)
       SELECT ?,?,?,'spend',
              -MIN(?,MAX(0,available_minutes)),
              available_minutes-MIN(?,MAX(0,available_minutes)),
              printf('ניצול זמן עצמי: %s (%d דקות)', ?, MIN(?,MAX(0,available_minutes))),
              ?,'child',?
       FROM children
       WHERE id=? AND family_id=? AND available_minutes>0`
    ).bind(
      transactionId,
      row.family_id,
      row.child_id,
      requestedCharge,
      requestedCharge,
      row.source,
      requestedCharge,
      usageLogId,
      now,
      row.child_id,
      row.family_id
    ),
    db.prepare(
      `INSERT INTO audit_log
        (id,family_id,actor_type,actor_id,action,entity_type,entity_id,metadata_json,created_at)
       SELECT ?,?,'child',?,'self_screen_usage_logged','screen_usage_log',?,?,?
       FROM children
       WHERE id=? AND family_id=? AND available_minutes>0`
    ).bind(
      generateId(),
      row.family_id,
      row.child_id,
      usageLogId,
      JSON.stringify({
        source: row.source,
        usedSeconds,
        requestedCharge,
      }),
      now,
      row.child_id,
      row.family_id
    ),
    db.prepare(
      `UPDATE children
       SET available_minutes=available_minutes-MIN(?,MAX(0,available_minutes)), updated_at=?
       WHERE id=? AND family_id=? AND available_minutes>0`
    ).bind(requestedCharge, now, row.child_id, row.family_id),
  ]);

  const transaction = await db.prepare(
    `SELECT amount, balance_after FROM minute_transactions WHERE id=?`
  ).bind(transactionId).first<{ amount: number; balance_after: number }>();

  if (!transaction) {
    const child = await db.prepare(
      `SELECT available_minutes FROM children WHERE id=? AND family_id=?`
    ).bind(row.child_id, row.family_id).first<{ available_minutes: number }>();
    return { spentMinutes: 0, newBalance: child?.available_minutes };
  }

  return {
    spentMinutes: Math.max(0, -Number(transaction.amount || 0)),
    newBalance: Number(transaction.balance_after),
  };
}

async function claimAndFinishExpiredSession(
  db: D1Database,
  row: SessionRow
): Promise<boolean> {
  const now = new Date().toISOString();

  // Claim the expiry atomically. Only the request that changes the row may
  // charge self-reported usage, preventing duplicate deductions if the cron
  // and a foreground refresh discover the same expiry at the same time.
  const claimed = await db.prepare(
    `UPDATE screen_sessions
     SET status='finished', remaining_seconds=0, ended_at=?, updated_at=?
     WHERE id=? AND status='running'`
  ).bind(now, now, row.id).run();

  const changes = Number((claimed as any)?.meta?.changes || 0);
  if (changes <= 0) return false;

  try {
    // Persist an expiry marker before billing. The minute cron uses this marker
    // to dispatch the time-up notification even when a foreground API request
    // (for example the parent dashboard poll) wins the race and closes first.
    await db.prepare(
      `INSERT INTO audit_log
        (id,family_id,actor_type,actor_id,action,entity_type,entity_id,metadata_json,created_at)
       VALUES (?,?,'system','screen_timer','screen_session_expired','screen_session',?,?,?)`
    ).bind(
      generateId(),
      row.family_id,
      row.id,
      JSON.stringify({ source: row.source, mode: row.mode || 'approved' }),
      now
    ).run();

    await recordSelfUsage(db, row, 0);
    return true;
  } catch (err) {
    // Make the expiry retryable if billing/logging unexpectedly fails.
    await db.prepare(
      `UPDATE screen_sessions
       SET status='running', ended_at=NULL, updated_at=?
       WHERE id=? AND status='finished'`
    ).bind(new Date().toISOString(), row.id).run();
    throw err;
  }
}

async function normalizeExpired(
  db: D1Database,
  row: SessionRow | null
): Promise<(SessionRow & { remaining_now: number; elapsed_now: number }) | null> {
  if (!row) return null;

  const remaining = remainingNow(row);
  const elapsed = elapsedNow(row, remaining);

  if (row.mode === 'parent_unlimited') return { ...row, remaining_now: 0, elapsed_now: elapsed };

  if (row.status === 'running' && remaining <= 0) {
    const finished = await claimAndFinishExpiredSession(db, row);
    const now = new Date().toISOString();

    return {
      ...row,
      status: 'finished',
      remaining_seconds: 0,
      ended_at: finished ? now : row.ended_at,
      remaining_now: 0,
      elapsed_now: row.allocated_seconds,
    };
  }

  return { ...row, remaining_now: remaining, elapsed_now: elapsed };
}

export type ExpiredScreenSession = {
  id: string;
  familyId: string;
  childId: string;
  source: string;
  mode: SessionMode;
};

export async function finalizeExpiredScreenSessions(
  db: D1Database
): Promise<ExpiredScreenSession[]> {
  const { results } = await db.prepare(
    `SELECT s.*,
       CASE WHEN r.reviewed_by='parent_unlimited' THEN 'parent_unlimited' WHEN r.reviewed_by=? THEN 'self' ELSE 'approved' END AS mode
     FROM screen_sessions s
     LEFT JOIN screen_time_requests r ON r.id=s.screen_time_request_id
     WHERE s.status='running'`
  ).bind(SELF_REVIEW_MARKER).all<SessionRow>();

  for (const row of results || []) {
    if (row.mode === 'parent_unlimited' || remainingNow(row) > 0) continue;
    await claimAndFinishExpiredSession(db, row);
  }

  // Notification delivery is decoupled from who finalized the session.
  // This closes a race where a parent/child foreground refresh could mark the
  // timer finished a few seconds before the cron and suppress the native push.
  const { results: pendingNotifications } = await db.prepare(
    `SELECT DISTINCT s.id, s.family_id, s.child_id, s.source,
       CASE WHEN r.reviewed_by='parent_unlimited' THEN 'parent_unlimited' WHEN r.reviewed_by=? THEN 'self' ELSE 'approved' END AS mode
     FROM screen_sessions s
     LEFT JOIN screen_time_requests r ON r.id=s.screen_time_request_id
     WHERE s.status='finished'
       AND EXISTS (
         SELECT 1 FROM audit_log a
         WHERE a.entity_type='screen_session'
           AND a.entity_id=s.id
           AND a.action='screen_session_expired'
       )
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.type='screen_time_up'
           AND n.entity_type='screen_session'
           AND n.entity_id=s.id
       )
     ORDER BY s.ended_at ASC
     LIMIT 100`
  ).bind(SELF_REVIEW_MARKER).all<SessionRow>();

  return (pendingNotifications || []).map((row) => ({
    id: row.id,
    familyId: row.family_id,
    childId: row.child_id,
    source: row.source,
    mode: row.mode || 'approved',
  }));
}

export async function getScreenSessionState(db: D1Database, familyId: string, childId: string) {
  const active = await db.prepare(
    `SELECT s.*,
       CASE WHEN r.reviewed_by='parent_unlimited' THEN 'parent_unlimited' WHEN r.reviewed_by=? THEN 'self' ELSE 'approved' END AS mode
     FROM screen_sessions s
     LEFT JOIN screen_time_requests r ON r.id=s.screen_time_request_id
     WHERE s.family_id=? AND s.child_id=? AND s.status IN ('running','paused')
     ORDER BY s.created_at DESC LIMIT 1`
  ).bind(SELF_REVIEW_MARKER, familyId, childId).first<SessionRow>();

  const normalized = await normalizeExpired(db, active || null);

  const { results: readyRequests } = await db.prepare(
    `SELECT r.id, r.approved_minutes, r.source, r.reviewed_at
     FROM screen_time_requests r
     LEFT JOIN screen_sessions s ON s.screen_time_request_id = r.id
     WHERE r.family_id=? AND r.child_id=? AND r.status='approved'
       AND r.approved_minutes > 0 AND s.id IS NULL
     ORDER BY r.reviewed_at DESC LIMIT 5`
  ).bind(familyId, childId).all();

  return {
    activeSession: normalized && ['running', 'paused'].includes(normalized.status) ? normalized : null,
    readyRequests: readyRequests || [],
    serverNowMs: Date.now(),
  };
}

export async function getFamilyActiveScreenSessions(
  db: D1Database,
  familyId: string
) {
  const { results } = await db.prepare(
    `SELECT s.*, c.name AS child_name, c.color AS child_color,
       CASE WHEN r.reviewed_by='parent_unlimited' THEN 'parent_unlimited' WHEN r.reviewed_by=? THEN 'self' ELSE 'approved' END AS mode
     FROM screen_sessions s
     JOIN children c ON c.id=s.child_id
     LEFT JOIN screen_time_requests r ON r.id=s.screen_time_request_id
     WHERE s.family_id=? AND s.status IN ('running','paused')
     ORDER BY s.created_at DESC`
  ).bind(SELF_REVIEW_MARKER, familyId).all<SessionRow & { child_name: string; child_color: string }>();

  const activeSessions = [];
  for (const row of results || []) {
    const normalized = await normalizeExpired(db, row);
    if (normalized && ['running', 'paused'].includes(normalized.status)) {
      activeSessions.push({
        ...normalized,
        child_name: row.child_name,
        child_color: row.child_color,
      });
    }
  }

  return activeSessions;
}

export async function startScreenSession(
  db: D1Database,
  familyId: string,
  childId: string,
  requestId: string
) {
  const existingActive = await db.prepare(
    `SELECT id FROM screen_sessions
     WHERE family_id=? AND child_id=? AND status IN ('running','paused') LIMIT 1`
  ).bind(familyId, childId).first();
  if (existingActive) return { success: false, error: 'כבר קיים טיימר פעיל' };

  const request = await db.prepare(
    `SELECT id, approved_minutes, source FROM screen_time_requests
     WHERE id=? AND family_id=? AND child_id=? AND status='approved' AND approved_minutes > 0`
  ).bind(requestId, familyId, childId).first<{ id: string; approved_minutes: number; source: string }>();
  if (!request) return { success: false, error: 'בקשת זמן מסך מאושרת לא נמצאה' };

  const already = await db.prepare(
    `SELECT id FROM screen_sessions WHERE screen_time_request_id=?`
  ).bind(requestId).first();
  if (already) return { success: false, error: 'זמן המסך הזה כבר הופעל בעבר' };

  const now = new Date().toISOString();
  const seconds = request.approved_minutes * 60;
  const id = generateId();

  try {
    await db.prepare(
      `INSERT INTO screen_sessions
        (id,family_id,child_id,screen_time_request_id,source,allocated_seconds,remaining_seconds,status,started_at,last_resumed_at,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,'running',?,?,?,?)`
    ).bind(id, familyId, childId, requestId, request.source, seconds, seconds, now, now, now, now).run();
  } catch (error) {
    if (isActiveSessionConflict(error)) return { success: false, error: 'כבר קיים טיימר פעיל' };
    throw error;
  }

  return { success: true, id };
}

// Unlimited stopwatch, explicitly started by an authenticated parent.
// Negative remaining_seconds stores elapsed running seconds; no countdown or prepayment.
export async function startParentScreenSession(
  db: D1Database, familyId: string, childId: string, source: string,
  clientRequestId: string
): Promise<{ success: boolean; id?: string; error?: string }> {
  if (!ALLOWED_SELF_SOURCES.has(source) || !/^[A-Za-z0-9._:-]{8,160}$/.test(clientRequestId)) {
    return { success: false, error: 'פרטי הטיימר אינם תקינים' };
  }
  const child = await db.prepare(
    'SELECT id FROM children WHERE id=? AND family_id=?'
  ).bind(childId, familyId).first();
  if (!child) return { success: false, error: 'הילד לא נמצא' };

  const requestId = `parent-timer:${familyId}:${clientRequestId}`;
  const sessionId = generateId();
  const now = new Date().toISOString();
  const findExisting = () => db.prepare(
    `SELECT s.id, s.child_id, s.source, r.reviewed_by FROM screen_sessions s
     JOIN screen_time_requests r ON r.id=s.screen_time_request_id
     WHERE s.screen_time_request_id=? AND s.family_id=?`
  ).bind(requestId, familyId).first<{ id: string; child_id: string; source: string; reviewed_by: string }>();
  const existingResult = (row: { id: string; child_id: string; source: string; reviewed_by: string }) =>
    row.child_id === childId && row.source === source && row.reviewed_by === 'parent_unlimited'
      ? { success: true, id: row.id }
      : { success: false, error: 'מזהה הבקשה כבר שימש לטיימר אחר' };
  const existing = await findExisting();
  if (existing) return existingResult(existing);
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO screen_time_requests
         (id,family_id,child_id,requested_minutes,approved_minutes,source,status,requested_at,reviewed_at,reviewed_by)
         VALUES (?,?,?,0,NULL,?,'cancelled',?,?,'parent_unlimited')`
      ).bind(requestId, familyId, childId, source, now, now),
      db.prepare(
        `INSERT INTO screen_sessions
         (id,family_id,child_id,screen_time_request_id,source,allocated_seconds,remaining_seconds,status,started_at,last_resumed_at,created_at,updated_at)
         VALUES (?,?,?,?,?,0,0,'running',?,?,?,?)`
      ).bind(sessionId, familyId, childId, requestId, source, now, now, now, now),
      db.prepare(
        `INSERT INTO audit_log
         (id,family_id,actor_type,actor_id,action,entity_type,entity_id,metadata_json,created_at)
         VALUES (?,?,'parent','parent','parent_screen_usage_started','screen_session',?,?,?)`
      ).bind(generateId(), familyId, sessionId, JSON.stringify({ source, clientRequestId }), now),
    ]);
  } catch (error) {
    const retry = await findExisting();
    if (retry) return existingResult(retry);
    if (isActiveSessionConflict(error)) return { success: false, error: 'כבר קיים טיימר פעיל' };
    throw error;
  }
  return { success: true, id: sessionId };
}

// Atomic settlement: the audit row is a unique claim of the exact session
// snapshot. Every subsequent statement is gated on that claim in the same batch.
async function stopParentUnlimitedSession(db: D1Database, row: SessionRow, remaining: number) {
  const now = new Date().toISOString();
  const spentMinutes = Math.ceil(elapsedNow(row, remaining) / 60);
  const operationId = generateId();
  const usageId = generateId();
  const transactionId = generateId();
  const guard = 'EXISTS (SELECT 1 FROM audit_log WHERE id=?)';
  const statements = [
    db.prepare(
      `INSERT INTO audit_log
       (id,family_id,actor_type,actor_id,action,entity_type,entity_id,metadata_json,created_at)
       SELECT ?,?,'system','screen_timer','parent_unlimited_usage_stopped','screen_session',?,?,?
       FROM screen_sessions WHERE id=? AND family_id=? AND child_id=? AND status=?
         AND updated_at=? AND remaining_seconds=? AND last_resumed_at IS ?`
    ).bind(operationId, row.family_id, row.id, JSON.stringify({ spentMinutes, source: row.source }), now,
      row.id, row.family_id, row.child_id, row.status, row.updated_at, row.remaining_seconds, row.last_resumed_at),
    db.prepare(
      `UPDATE screen_sessions SET status='stopped', remaining_seconds=?, ended_at=?, updated_at=?
       WHERE id=? AND ${guard}`
    ).bind(remaining, now, now, row.id, operationId),
  ];
  if (spentMinutes > 0) statements.push(
    db.prepare(
      `INSERT INTO screen_usage_logs
       (id,family_id,child_id,screen_time_request_id,source,minutes,reason,created_by,created_at)
       SELECT ?,?,?,?, ?,?,'ניצול זמן באישור הורה','parent',? WHERE ${guard}`
    ).bind(usageId, row.family_id, row.child_id, row.screen_time_request_id, row.source, spentMinutes, now, operationId),
    db.prepare(
      `UPDATE children SET available_minutes=available_minutes-?, updated_at=?
       WHERE id=? AND family_id=? AND ${guard}`
    ).bind(spentMinutes, now, row.child_id, row.family_id, operationId),
    db.prepare(
      `INSERT INTO minute_transactions
       (id,family_id,child_id,type,amount,balance_after,reason,screen_usage_log_id,screen_time_request_id,created_by,created_at)
       SELECT ?,?,id,'spend',?,available_minutes,?,?,?,'parent',? FROM children
       WHERE id=? AND family_id=? AND ${guard}`
    ).bind(transactionId, row.family_id, -spentMinutes, 'ניצול זמן באישור הורה', usageId,
      row.screen_time_request_id, now, row.child_id, row.family_id, operationId),
  );
  const result = await db.batch(statements);
  if (!Number(result[0]?.meta?.changes || 0)) return { success: false, error: 'הטיימר כבר הסתיים או השתנה' };
  const child = await db.prepare('SELECT available_minutes FROM children WHERE id=? AND family_id=?')
    .bind(row.child_id, row.family_id).first<{ available_minutes: number }>();
  return { success: true, id: row.id, elapsedSeconds: elapsedNow(row, remaining), remainingSeconds: 0, mode: 'parent_unlimited', spentMinutes, newBalance: child?.available_minutes };
}

export async function startSelfScreenSession(
  db: D1Database,
  familyId: string,
  childId: string,
  source: string
) {
  if (!ALLOWED_SELF_SOURCES.has(source)) {
    return { success: false, error: 'מקור זמן המסך אינו תקין' };
  }

  const existingActive = await db.prepare(
    `SELECT id FROM screen_sessions
     WHERE family_id=? AND child_id=? AND status IN ('running','paused') LIMIT 1`
  ).bind(familyId, childId).first();
  if (existingActive) return { success: false, error: 'כבר קיים טיימר פעיל' };

  const child = await db.prepare(
    `SELECT available_minutes FROM children WHERE id=? AND family_id=?`
  ).bind(childId, familyId).first<{ available_minutes: number }>();

  const availableMinutes = Math.max(0, Number(child?.available_minutes || 0));
  if (availableMinutes <= 0) {
    return { success: false, error: 'אין כרגע דקות זמינות לניצול' };
  }

  const now = new Date().toISOString();
  const requestId = generateId();
  const sessionId = generateId();
  const seconds = availableMinutes * 60;

  // screen_sessions currently requires a request id. This hidden cancelled request
  // is only a technical anchor and is excluded from normal approval flows.
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO screen_time_requests
          (id,family_id,child_id,requested_minutes,approved_minutes,source,status,requested_at,reviewed_at,reviewed_by)
         VALUES (?,?,?,0,NULL,?,'cancelled',?,?,?)`
      ).bind(requestId, familyId, childId, source, now, now, SELF_REVIEW_MARKER),
      db.prepare(
        `INSERT INTO screen_sessions
          (id,family_id,child_id,screen_time_request_id,source,allocated_seconds,remaining_seconds,status,started_at,last_resumed_at,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,'running',?,?,?,?)`
      ).bind(sessionId, familyId, childId, requestId, source, seconds, seconds, now, now, now, now),
      db.prepare(
        `INSERT INTO audit_log
          (id,family_id,actor_type,actor_id,action,entity_type,entity_id,metadata_json,created_at)
         VALUES (?,?,'child',?,'self_screen_usage_started','screen_session',?,?,?)`
      ).bind(
        generateId(),
        familyId,
        childId,
        sessionId,
        JSON.stringify({ source, maxMinutes: availableMinutes }),
        now
      ),
    ]);
  } catch (error) {
    if (isActiveSessionConflict(error)) return { success: false, error: 'כבר קיים טיימר פעיל' };
    throw error;
  }

  return { success: true, id: sessionId, maxMinutes: availableMinutes };
}

export async function pauseScreenSession(db: D1Database, familyId: string, childId: string, expectedId: string | null = null) {
  const row = await db.prepare(
    `SELECT s.*,
       CASE WHEN r.reviewed_by='parent_unlimited' THEN 'parent_unlimited' WHEN r.reviewed_by=? THEN 'self' ELSE 'approved' END AS mode
     FROM screen_sessions s
     LEFT JOIN screen_time_requests r ON r.id=s.screen_time_request_id
     WHERE s.family_id=? AND s.child_id=? AND s.status='running'
     AND (? IS NULL OR s.id=?)
     ORDER BY s.created_at DESC LIMIT 1`
  ).bind(SELF_REVIEW_MARKER, familyId, childId, expectedId, expectedId).first<SessionRow>();
  if (!row) return { success: false, error: 'אין טיימר פעיל' };

  const remaining = remainingNow(row);
  const now = new Date().toISOString();

  if (row.mode !== 'parent_unlimited' && remaining <= 0) {
    await claimAndFinishExpiredSession(db, row);
    return { success: true, remainingSeconds: 0, status: 'finished', spentMinutes: 0 };
  }

  const paused = await db.prepare(
    `UPDATE screen_sessions
     SET status='paused', remaining_seconds=?, paused_at=?, updated_at=?
     WHERE id=? AND status='running' AND updated_at=? AND last_resumed_at IS ?`
  ).bind(remaining, now, now, row.id, row.updated_at, row.last_resumed_at).run();

  if (Number((paused as any)?.meta?.changes || 0) <= 0) {
    return { success: false, error: 'הטיימר השתנה, נסה שוב' };
  }

  return { success: true, id: row.id, remainingSeconds: remaining, status: 'paused', spentMinutes: 0 };
}

export async function resumeScreenSession(db: D1Database, familyId: string, childId: string, expectedId: string | null = null) {
  const row = await db.prepare(
    `SELECT s.*, CASE WHEN r.reviewed_by='parent_unlimited' THEN 'parent_unlimited' ELSE 'approved' END AS mode
     FROM screen_sessions s LEFT JOIN screen_time_requests r ON r.id=s.screen_time_request_id
     WHERE s.family_id=? AND s.child_id=? AND s.status='paused'
       AND (? IS NULL OR s.id=?)
     ORDER BY s.created_at DESC LIMIT 1`
  ).bind(familyId, childId, expectedId, expectedId).first<SessionRow>();
  if (!row) return { success: false, error: 'אין טיימר מושהה' };
  if (row.mode !== 'parent_unlimited' && row.remaining_seconds <= 0) return { success: false, error: 'זמן המסך הסתיים' };

  const now = new Date().toISOString();
  const resumed = await db.prepare(
    `UPDATE screen_sessions
     SET status='running', last_resumed_at=?, paused_at=NULL, updated_at=?
     WHERE id=? AND status='paused' AND updated_at=?`
  ).bind(now, now, row.id, row.updated_at).run();

  return Number(resumed?.meta?.changes || 0) > 0 ? { success: true, id: row.id } : { success: false, error: 'הטיימר השתנה, נסה שוב' };
}

export async function stopScreenSession(db: D1Database, familyId: string, childId: string, expectedId: string | null = null) {
  const row = await db.prepare(
    `SELECT s.*,
       CASE WHEN r.reviewed_by='parent_unlimited' THEN 'parent_unlimited' WHEN r.reviewed_by=? THEN 'self' ELSE 'approved' END AS mode
     FROM screen_sessions s
     LEFT JOIN screen_time_requests r ON r.id=s.screen_time_request_id
     WHERE s.family_id=? AND s.child_id=? AND s.status IN ('running','paused')
     AND (? IS NULL OR s.id=?)
     ORDER BY s.created_at DESC LIMIT 1`
  ).bind(SELF_REVIEW_MARKER, familyId, childId, expectedId, expectedId).first<SessionRow>();
  if (!row) return { success: false, error: 'אין טיימר פעיל' };

  const remaining = remainingNow(row);
  const now = new Date().toISOString();

  if (row.mode === 'parent_unlimited') return stopParentUnlimitedSession(db, row, remaining);

  // Claim the stop before billing so a simultaneous expiry sweep cannot
  // charge the same self-reported session twice.
  const stopped = await db.prepare(
    `UPDATE screen_sessions
     SET status='stopped', remaining_seconds=?, ended_at=?, updated_at=?
     WHERE id=? AND status IN ('running','paused')`
  ).bind(remaining, now, now, row.id).run();

  if (Number((stopped as any)?.meta?.changes || 0) <= 0) {
    return { success: false, error: 'הטיימר כבר הסתיים או השתנה' };
  }

  try {
    const usage = await recordSelfUsage(db, row, remaining);

    return {
      success: true,
      id: row.id,
      elapsedSeconds: elapsedNow(row, remaining),
      remainingSeconds: remaining,
      mode: row.mode || 'approved',
      spentMinutes: usage.spentMinutes,
      newBalance: usage.newBalance,
    };
  } catch (err) {
    // Restore the previous state so the user can retry if billing/logging fails.
    await db.prepare(
      `UPDATE screen_sessions
       SET status=?, remaining_seconds=?, ended_at=?, updated_at=?
       WHERE id=? AND status='stopped'`
    ).bind(
      row.status,
      row.remaining_seconds,
      row.ended_at,
      new Date().toISOString(),
      row.id
    ).run();
    throw err;
  }
}
