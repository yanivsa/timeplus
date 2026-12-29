import type { Env } from './types';
import { generateId } from './crypto';
import { sendNotification, type SendNotificationParams } from './notifications';

type TimerAction = 'started' | 'paused' | 'resumed' | 'stopped' | 'expired';

interface TimerEvent {
  familyId: string;
  childId: string;
  sessionId: string;
  action: TimerAction;
  elapsedSeconds?: number;
  balance?: number;
}

const labels: Record<TimerAction, { type: SendNotificationParams['type']; verb: string }> = {
  started: { type: 'screen_timer_started', verb: 'הפעיל/ה את השעון' },
  paused: { type: 'screen_timer_paused', verb: 'השהה/תה את השעון' },
  resumed: { type: 'screen_timer_resumed', verb: 'חידש/ה את השעון' },
  stopped: { type: 'screen_timer_stopped', verb: 'עצר/ה את השעון' },
  expired: { type: 'screen_timer_expired', verb: 'סיים/ה את זמן המסך' },
};

export async function getTimerNotificationPreference(db: D1Database, familyId: string): Promise<boolean> {
  const row = await db.prepare('SELECT timer_notifications_enabled FROM family_settings WHERE family_id=?')
    .bind(familyId).first<{ timer_notifications_enabled: number }>();
  return row?.timer_notifications_enabled === 1;
}

export async function setTimerNotificationPreference(db: D1Database, familyId: string, enabled: boolean): Promise<void> {
  const result = await db.prepare('UPDATE family_settings SET timer_notifications_enabled=?, updated_at=? WHERE family_id=?')
    .bind(enabled ? 1 : 0, new Date().toISOString(), familyId).run();
  if (!Number(result.meta.changes || 0)) throw new Error('Family settings not found');
}

export function formatTimerDuration(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  return Math.floor(value / 60) + ' דקות ו-' + (value % 60) + ' שניות';
}

// Called only after a successful server-side transition. Failure must never
// affect the timer or its ledger. Stable ids deduplicate start/stop/expiry;
// each successful pause/resume is a distinct event (transition CAS is upstream).
export async function sendParentTimerNotification(env: Env, event: TimerEvent): Promise<void> {
  try {
    const { familyId, childId, sessionId, action } = event;
    if (!await getTimerNotificationPreference(env.DB, familyId)) return;
    const row = await env.DB.prepare(
      'SELECT c.name, c.available_minutes, s.allocated_seconds FROM children c JOIN screen_sessions s ON s.child_id=c.id AND s.family_id=c.family_id WHERE c.id=? AND c.family_id=? AND s.id=?'
    ).bind(childId, familyId, sessionId).first<{ name: string; available_minutes: number; allocated_seconds: number }>();
    if (!row) return;

    const label = labels[action];
    const title = row.name + ' ' + label.verb;
    const balance = event.balance ?? row.available_minutes;
    const elapsed = action === 'expired' ? row.allocated_seconds : event.elapsedSeconds;
    const message = (typeof elapsed === 'number' && Number.isFinite(elapsed)
      ? 'משך הניצול: ' + formatTimerDuration(elapsed) + '. ' : '') + 'יתרה: ' + balance + ' דקות.';
    const notificationId = 'timer:' + sessionId + ':' + action +
      (action === 'paused' || action === 'resumed' ? ':' + generateId() : '');

    // Atomically claim the notification and recheck preference at insertion.
    // This also makes overlapping expiry cron executions harmless.
    const inserted = await env.DB.prepare(
      "INSERT OR IGNORE INTO notifications (id,family_id,recipient_role,recipient_child_id,type,title,message,entity_type,entity_id,created_at) SELECT ?,?,'parent',NULL,?,?,?,'screen_session',?,? WHERE EXISTS (SELECT 1 FROM family_settings WHERE family_id=? AND timer_notifications_enabled=1)"
    ).bind(notificationId, familyId, label.type, title, message, sessionId, new Date().toISOString(), familyId).run();
    if (!Number(inserted.meta.changes || 0)) return;

    await sendNotification(env.DB, env, {
      familyId, recipientRole: 'parent', type: label.type, title, message,
      entityType: 'screen_session', entityId: sessionId, skipDbInsert: true, notificationId,
    });
  } catch (error) {
    console.error('Parent timer notification failed:', error);
  }
}
