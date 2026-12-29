import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');
const source = {
  index: read('../src/index.ts'),
  tasks: read('../src/tasks.ts'),
  wallet: read('../src/wallet.ts'),
  sessions: read('../src/screen-sessions.ts'),
  evidence: read('../src/evidence.ts'),
  evidenceReview: read('../src/evidence-review.ts'),
  ai: read('../src/ai-verification.ts'),
  timezone: read('../src/timezone.ts'),
  authContext: read('../../web/src/context/AuthContext.tsx'),
  mainActivity: read('../../android/app/src/main/java/com/yanivsa/timeplus/MainActivity.kt'),
  runtimeQa: read('../../.github/workflows/android-runtime-qa.yml'),
};

const migrationUrl = new URL('../migrations/0008_production_hardening.sql', import.meta.url);
const migration = existsSync(migrationUrl) ? readFileSync(migrationUrl, 'utf8') : '';
const consistencyMigrationUrl = new URL('../migrations/0009_consistency_security_hardening.sql', import.meta.url);
const consistencyMigration = existsSync(consistencyMigrationUrl) ? readFileSync(consistencyMigrationUrl, 'utf8') : '';

function between(text, start, end) {
  const a = text.indexOf(start);
  assert.notEqual(a, -1, `missing start marker: ${start}`);
  const b = text.indexOf(end, a + start.length);
  assert.notEqual(b, -1, `missing end marker: ${end}`);
  return text.slice(a, b);
}

test('parent child-details task query joins task_templates before using tt.schedule_type', () => {
  const block = between(source.index, "pathname.match(/^\\/api\\/parent\\/children\\/[^/]+\\/details$/)", "pathname === '/api/parent/stats'");
  assert.match(block, /LEFT JOIN task_templates tt ON tt\.id\s*=\s*ti\.template_id/);
  assert.match(block, /tt\.schedule_type/);
});

test('repeatable task generation copies every AI verification field', () => {
  const ensureRepeatable = between(source.tasks, "if (tpl.schedule_type === 'repeatable')", 'continue;');
  for (const field of ['verification_mode', 'verification_rules_json', 'allow_video_proof', 'auto_approve_enabled', 'max_daily_auto_awards']) {
    assert.match(ensureRepeatable, new RegExp(field), `ensureDailyTaskInstances repeatable insert must copy ${field}`);
  }

  const submitRepeatable = between(source.tasks, 'export async function submitTask', 'export async function approveTask');
  for (const field of ['verification_mode', 'verification_rules_json', 'allow_video_proof', 'auto_approve_enabled', 'max_daily_auto_awards']) {
    assert.match(submitRepeatable, new RegExp(field), `submitTask repeatable insert must copy ${field}`);
  }
});

test('production hardening migration enforces one correction and one active timer per child', () => {
  assert.ok(migration, '0008_production_hardening.sql must exist');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS screen_usage_corrections/i);
  assert.match(migration, /usage_log_id\s+TEXT\s+NOT NULL\s+UNIQUE/i);
  assert.match(migration, /CREATE UNIQUE INDEX[\s\S]*screen_sessions\s*\(\s*child_id\s*\)[\s\S]*WHERE status IN \('running','paused'\)/i);
});

test('consistency hardening migration adds DB-enforced task generation and review operation invariants', () => {
  assert.ok(consistencyMigration, '0009_consistency_security_hardening.sql must exist');
  assert.match(consistencyMigration, /ALTER TABLE task_instances ADD COLUMN generation_key TEXT/i);
  assert.match(consistencyMigration, /ALTER TABLE task_instances ADD COLUMN rejection_operation_id TEXT/i);
  assert.match(consistencyMigration, /ALTER TABLE task_submissions ADD COLUMN evidence_review_operation_id TEXT/i);
  assert.match(consistencyMigration, /CREATE UNIQUE INDEX[\s\S]*task_instances\s*\(\s*generation_key\s*\)[\s\S]*WHERE generation_key IS NOT NULL/i);
});

test('usage correction claims once and refunds atomically with arithmetic balance update', () => {
  const block = between(source.wallet, 'export async function correctUsage', 'export async function getChildWalletSummary');
  assert.match(block, /screen_usage_corrections/);
  assert.match(block, /db\.batch\s*\(/);
  assert.match(block, /available_minutes\s*=\s*available_minutes\s*\+\s*\?/);
  assert.match(block, /already|כבר/);
});

test('screen-time approval commits request, wallet and ledger in one guarded D1 batch', () => {
  const block = between(source.wallet, 'export async function reviewScreenTimeRequest', 'export async function logManualScreenUsage');
  assert.match(block, /db\.batch\s*\(/);
  assert.match(block, /available_minutes\s*=\s*available_minutes\s*-\s*\?/);
  assert.match(block, /meta\?\.changes|meta\.changes/);
});

test('task approval batches the guarded approval claim with minute credit and ledger write', () => {
  const block = between(source.tasks, 'export async function approveTask', 'export async function rejectTask');
  assert.match(block, /db\.batch\s*\(/);
  assert.match(block, /available_minutes\s*=\s*available_minutes\s*\+\s*\?/);
  assert.match(block, /reviewed_at\s*=\s*\?/);
});

test('timer starts convert active-session uniqueness races into a friendly conflict', () => {
  assert.match(source.sessions, /isActiveSessionConflict|active session conflict/i);
  const approved = between(source.sessions, 'export async function startScreenSession', 'export async function startSelfScreenSession');
  const self = between(source.sessions, 'export async function startSelfScreenSession', 'export async function pauseScreenSession');
  assert.match(approved, /catch/);
  assert.match(self, /catch/);
});

test('evidence completion transitions task and submission together in one linked batch', () => {
  const block = between(source.evidence, 'async function completeEvidenceSubmission', 'async function getChildEvidence');
  assert.match(block, /env\.DB\.batch\s*\(/);
  assert.match(block, /submitted_at\s*=\s*\?/);
  assert.match(block, /verification_status\s*=\s*\?/);
  assert.match(block, /EXISTS\s*\(\s*SELECT 1 FROM task_instances/i);
});

test('Android native bridge persists bearer auth across allowed origin fallback', () => {
  assert.match(source.mainActivity, /fun getAuthToken\(\): String/);
  assert.match(source.mainActivity, /fun setAuthToken\(token: String\)/);
  assert.match(source.mainActivity, /fun clearAuthToken\(\)/);
  assert.match(source.authContext, /getAuthToken/);
  assert.match(source.authContext, /setAuthToken/);
  assert.match(source.authContext, /clearAuthToken/);
});

test('logout revokes bearer and cookie sessions, not only the cookie token', () => {
  const block = between(source.index, "pathname === '/api/auth/logout'", "pathname === '/api/auth/me'");
  assert.match(block, /Authorization/);
  assert.match(block, /Bearer/);
  assert.match(block, /bearerToken/);
  assert.match(block, /deleteSession/);
});

test('wallet reporting uses DST-aware Israel UTC boundaries and no fixed +3-hour SQL shift', () => {
  assert.doesNotMatch(source.wallet, /date\(created_at, '\+3 hours'\)/);
  assert.match(source.timezone, /getIsraelUtcRange/);
  assert.match(source.wallet, /getIsraelUtcRange/);
  assert.match(source.wallet, /created_at\s*>=\s*\?[\s\S]*created_at\s*<\s*\?/);
});

test('evidence decisions dispatch push without duplicating in-app notification rows', () => {
  assert.match(source.evidenceReview, /sendNotification/);
  assert.match(source.evidenceReview, /skipDbInsert:\s*true/);
  assert.match(source.ai, /sendNotification/);
  assert.match(source.ai, /skipDbInsert:\s*true/);

  const rejectRoute = between(source.index, "pathname.match(/^\\/api\\/parent\\/tasks\\/[^/]+\\/reject$/)", "pathname.match(/^\\/api\\/parent\\/screen-time");
  assert.match(rejectRoute, /skipDbInsert:\s*true/);
});

test('Android runtime QA runs automatically on pushes to main', () => {
  assert.match(source.runtimeQa, /push:[\s\S]*branches:[\s\S]*- main/);
});


test('parent timer notifications are scoped and triggered after successful child transitions', () => {
  const helper = read('../src/timer-notifications.ts');
  const bell = read('../../web/src/components/NotificationBell.tsx');
  const migration = read('../migrations/0012_parent_timer_notifications.sql');
  for (const [route, action] of [['self-start','started'],['start','started'],['pause','paused'],['resume','resumed'],['stop','stopped']]) {
    const block = source.index.split("pathname === '/api/child/screen-session/" + route + "'")[1].split('return json')[0];
    assert.ok(block.indexOf('if (!result.success)') < block.indexOf('sendParentTimerNotification'));
    assert.ok(block.includes("action: '" + action + "'"));
    assert.ok(block.includes('familyId: user.familyId, childId: user.id'));
  }
  assert.ok(source.index.includes("result.status === 'paused' && result.id"));
  assert.ok(source.index.includes("action: 'expired'"));
  assert.ok(source.index.indexOf("if (user.role !== 'parent')") < source.index.indexOf("pathname === '/api/parent/timer-notifications'"));
  assert.ok(helper.includes('INSERT OR IGNORE INTO notifications'));
  assert.ok(helper.includes('timer_notifications_enabled=1'));
  assert.ok(helper.includes("recipientRole: 'parent'"));
  assert.ok(helper.includes('skipDbInsert: true, notificationId'));
  assert.ok(migration.includes('DEFAULT 1 CHECK'));
  assert.ok(bell.includes("userRole === 'parent'"));
  assert.ok(bell.includes('checked={timerNotifications === true}'));
});


test('timer notification dispatch handles opt-out, duplicate events, child isolation and real duration', async () => {
  const ts = (await import('typescript')).default;
  const vm = await import('node:vm');
  const compiled = ts.transpileModule(read('../src/timer-notifications.ts'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const sent = [];
  const claimed = new Set();
  const preferences = new Map([['family-a', 1], ['family-b', 0]]);
  let sequence = 0;
  const child = { name: 'אורי', available_minutes: 40, allocated_seconds: 3900 };
  const db = {
    prepare(sql) {
      return { bind(...args) { return {
        async first() {
          if (sql.startsWith('SELECT timer_notifications_enabled')) return { timer_notifications_enabled: preferences.get(args[0]) };
          if (sql.startsWith('SELECT c.name')) return args[0] === 'child-a' && args[1] === 'family-a' && args[2] === 'session-a' ? child : null;
          throw new Error('unexpected query: ' + sql);
        },
        async run() {
          if (sql.startsWith('UPDATE family_settings')) {
            preferences.set(args[2], args[0]); return { meta: { changes: 1 } };
          }
          if (sql.startsWith('INSERT OR IGNORE INTO notifications')) {
            if (claimed.has(args[0]) || preferences.get(args[7]) !== 1) return { meta: { changes: 0 } };
            claimed.add(args[0]); return { meta: { changes: 1 } };
          }
          throw new Error('unexpected write: ' + sql);
        },
      }; } };
    },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require: (name) => name === './crypto' ? { generateId: () => 'event-' + (++sequence) } :
      name === './notifications' ? { sendNotification: async (_db, _env, params) => sent.push(params) } : {},
    console: { error: (...args) => { throw new Error(args.join(' ')); } },
  });
  const env = { DB: db };
  const base = { familyId: 'family-a', childId: 'child-a', sessionId: 'session-a' };
  const dispatch = (action, details = {}) => exports.sendParentTimerNotification(env, { ...base, action, ...details });
  await Promise.all([dispatch('started'), dispatch('started')]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].recipientRole, 'parent');
  assert.equal(sent[0].familyId, 'family-a');
  assert.match(sent[0].message, /40 דקות/);
  await dispatch('paused');
  await dispatch('resumed');
  await dispatch('paused');
  await dispatch('resumed');
  assert.equal(new Set(sent.map(n => n.notificationId)).size, 5);
  await dispatch('stopped', { elapsedSeconds: 1505, balance: 35 });
  assert.match(sent.at(-1).message, /25 דקות ו-5 שניות/);
  assert.match(sent.at(-1).message, /35 דקות/);
  await Promise.all([dispatch('expired'), dispatch('expired')]);
  assert.equal(sent.length, 7);
  assert.match(sent.at(-1).message, /65 דקות ו-0 שניות/);
  await dispatch('started', { childId: 'foreign-child' });
  await dispatch('started', { familyId: 'family-b' });
  await exports.setTimerNotificationPreference(db, 'family-a', false);
  assert.equal(await exports.getTimerNotificationPreference(db, 'family-a'), false);
  await dispatch('paused');
  assert.equal(sent.length, 7);
  await exports.setTimerNotificationPreference(db, 'family-a', true);
  await dispatch('resumed');
  assert.equal(sent.length, 8);
});
