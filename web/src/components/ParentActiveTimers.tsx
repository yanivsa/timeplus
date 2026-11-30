import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock3, Pause, Play, Tv } from 'lucide-react';
import { apiRequest } from '../services/api';

type ActiveScreenSession = {
  id: string;
  child_id: string;
  child_name: string;
  child_color?: string | null;
  source: string;
  mode?: 'approved' | 'self' | 'parent_unlimited';
  status: 'running' | 'paused';
  allocated_seconds: number;
  remaining_seconds: number;
  remaining_now?: number;
  elapsed_now?: number;
  walletBalance?: number;
};

const POLL_INTERVAL_MS = 10000;
const MAX_LATENCY_COMPENSATION_MS = 2000;

const sourceLabels: Record<string, string> = {
  playstation: 'PlayStation',
  vr: 'VR',
  tv: 'טלוויזיה',
  computer: 'מחשב',
  tablet: 'טאבלט',
  phone: 'טלפון',
  youtube: 'YouTube',
  other: 'אחר',
};

function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

export const ParentActiveTimers: React.FC = () => {
  const [sessions, setSessions] = useState<ActiveScreenSession[]>([]);
  const [syncedAt, setSyncedAt] = useState(() => performance.now());
  const [tick, setTick] = useState(() => performance.now());
  const refreshInFlight = useRef(false);
  const refreshQueued = useRef(false);
  const refreshEpoch = useRef(0);
  const activeIdsRef = useRef('');
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const expiryRefreshAttemptedFor = useRef<Set<string>>(new Set());

  const loadSessions = useCallback(async function load() {
    if (refreshInFlight.current) { refreshQueued.current = true; return; }
    refreshInFlight.current = true;
    const requestStartedAt = performance.now();
    const epoch = refreshEpoch.current;

    try {
      const res = await apiRequest('/api/parent/dashboard');
      const receivedAt = performance.now();
      const roundTripMs = Math.max(0, receivedAt - requestStartedAt);
      const latencyCompensationMs = Math.min(MAX_LATENCY_COMPENSATION_MS, roundTripMs / 2);

      if (epoch !== refreshEpoch.current) return;
      const nextSessions: ActiveScreenSession[] = (res.activeScreenSessions || []).map((session: ActiveScreenSession) => {
        const child = (res.children || []).find((c: any) => c.id === session.child_id);
        const balance = child?.wallet?.availableMinutes;
        return { ...session, walletBalance: typeof balance === 'number' ? balance : undefined };
      });
      setSessions(nextSessions);
      const activeIds = nextSessions.map(s => s.id).sort().join(',');
      if (activeIds !== activeIdsRef.current) {
        activeIdsRef.current = activeIds;
        window.dispatchEvent(new Event('timeplus:parent-timers-refreshed'));
      }
      // remaining_now is calculated on the server. Move the local baseline back by
      // roughly half the request RTT so slow connections do not visibly add time.
      setSyncedAt(receivedAt - latencyCompensationMs);
      setTick(receivedAt);
      expiryRefreshAttemptedFor.current.clear();
    } catch (err) {
      console.error('Failed to load active child screen timers', err);
    } finally {
      refreshInFlight.current = false;
      if (refreshQueued.current) { refreshQueued.current = false; void load(); }
    }
  }, []);

  useEffect(() => {
    loadSessions();

    const refreshInterval = window.setInterval(() => {
      if (document.visibilityState === 'visible') loadSessions();
    }, POLL_INTERVAL_MS);

    const syncWhenVisible = () => {
      if (document.visibilityState === 'visible') loadSessions();
    };

    document.addEventListener('visibilitychange', syncWhenVisible);
    window.addEventListener('focus', loadSessions);
    window.addEventListener('pageshow', loadSessions);
    window.addEventListener('timeplus:screen-session-changed', loadSessions);

    return () => {
      window.clearInterval(refreshInterval);
      document.removeEventListener('visibilitychange', syncWhenVisible);
      window.removeEventListener('focus', loadSessions);
      window.removeEventListener('pageshow', loadSessions);
      window.removeEventListener('timeplus:screen-session-changed', loadSessions);
    };
  }, [loadSessions]);

  const hasRunningSession = sessions.some((session) => session.status === 'running');

  useEffect(() => {
    if (!hasRunningSession) return;

    const timer = window.setInterval(() => setTick(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningSession]);

  useEffect(() => {
    const secondsSinceSync = Math.max(0, Math.floor((tick - syncedAt) / 1000));
    const newlyExpiredIds = sessions
      .filter((session) => {
        if (session.mode === 'parent_unlimited' || session.status !== 'running') return false;
        const baseRemaining = Number(session.remaining_now ?? session.remaining_seconds ?? 0);
        return baseRemaining - secondsSinceSync <= 0;
      })
      .map((session) => session.id)
      .filter((id) => !expiryRefreshAttemptedFor.current.has(id));

    if (newlyExpiredIds.length > 0) {
      newlyExpiredIds.forEach((id) => expiryRefreshAttemptedFor.current.add(id));
      // One immediate refresh per locally expired session. If the network is down,
      // the normal polling loop retries later instead of hammering the API every second.
      loadSessions();
    }
  }, [tick, syncedAt, sessions, loadSessions]);

  const control = async (session: ActiveScreenSession, action: 'pause' | 'resume' | 'stop') => {
    if (busyRef.current) return;
    if (action === 'stop' && !window.confirm('לסיים את ניצול הזמן ולנכות את הדקות שנוצלו?')) return;
    busyRef.current = true;
    setBusyId(session.id);
    setActionError('');
    try {
      await apiRequest(`/api/parent/screen-session/${action}`, {
        method: 'POST', body: JSON.stringify({ childId: session.child_id, sessionId: session.id }),
      });
      refreshEpoch.current++;
      if (action === 'stop') setSessions((old) => old.filter((s) => s.id !== session.id));
      await loadSessions();
      window.dispatchEvent(new Event('timeplus:screen-session-changed'));
    } catch (error: any) {
      setActionError(error.message || 'פעולת השעון נכשלה');
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  };

  if (sessions.length === 0) return null;

  const secondsSinceSync = Math.max(0, Math.floor((tick - syncedAt) / 1000));

  return (
    <section className="relative z-20 max-w-5xl mx-auto px-4 pt-4" aria-label="זמן מסך פעיל עכשיו">
      <div className="rounded-3xl border border-cyan-400/40 bg-cyan-950/35 shadow-xl shadow-cyan-950/20 overflow-hidden">
        <div className="px-4 py-3 border-b border-cyan-400/20 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Clock3 className="h-5 w-5 text-cyan-300" />
            <div>
              <div className="text-sm font-black text-white">זמן מסך פעיל עכשיו</div>
              <div className="text-[11px] text-cyan-200/70">השעון נספר חי ומסתנכרן אוטומטית מול השרת</div>
            </div>
          </div>
          <span className="px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-400/30 text-emerald-300 text-[10px] font-bold whitespace-nowrap">
            {sessions.length} פעיל{sessions.length > 1 ? 'ים' : ''}
          </span>
        </div>

        {actionError && <p role="alert" className="p-2 text-xs text-red-300">{actionError}</p>}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 p-3">
          {sessions.map((session) => {
            const unlimited = session.mode === 'parent_unlimited';
            const isRunning = session.status === 'running';
            const localElapsed = isRunning ? secondsSinceSync : 0;
            const baseRemaining = Number(session.remaining_now ?? session.remaining_seconds ?? 0);
            const remaining = Math.max(0, baseRemaining - localElapsed);
            const baseElapsed = Number(
              session.elapsed_now ?? Math.max(0, Number(session.allocated_seconds || 0) - baseRemaining)
            );
            const elapsed = Math.max(
              0,
              unlimited ? baseElapsed + localElapsed : Math.min(Number(session.allocated_seconds || 0), baseElapsed + localElapsed)
            );
            const sourceLabel = sourceLabels[session.source] || session.source || 'מסך';

            return (
              <div
                key={session.id}
                className="rounded-2xl bg-night-950/75 border border-cyan-400/20 p-3.5 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 flex items-center gap-3">
                  <div
                    className="h-10 w-10 rounded-xl flex items-center justify-center border shrink-0"
                    style={{
                      borderColor: session.child_color || '#22d3ee',
                      backgroundColor: `${session.child_color || '#22d3ee'}20`,
                    }}
                  >
                    <Tv className="h-5 w-5" style={{ color: session.child_color || '#22d3ee' }} />
                  </div>

                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-bold text-sm text-white truncate">{session.child_name}</span>
                      <span className="text-[10px] text-cyan-300/80 whitespace-nowrap">{sourceLabel}</span>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[11px]">
                      {isRunning ? (
                        <>
                          <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                          <Play className="h-3 w-3 text-emerald-300" />
                          <span className="text-emerald-300 font-bold">פועל עכשיו</span>
                        </>
                      ) : (
                        <>
                          <span className="h-2 w-2 rounded-full bg-amber-400" />
                          <Pause className="h-3 w-3 text-amber-300" />
                          <span className="text-amber-300 font-bold">מושהה</span>
                        </>
                      )}
                      <span className="text-purple-400">•</span>
                      <span className="text-purple-300/80">
                        {unlimited ? 'ניצול באישור הורה' : session.mode === 'self' ? 'ניצול עצמי' : 'זמן שאושר'}
                      </span>
                    </div>
                  </div>
                </div>

                <div
                  className="text-left shrink-0 min-w-[92px]"
                  aria-label={unlimited ? `נוצלו ${formatDuration(elapsed)}` : `נותרו ${formatDuration(remaining)}, נוצלו ${formatDuration(elapsed)}`}
                >
                  <div className="font-mono text-2xl font-black tracking-tight text-cyan-200 tabular-nums" aria-hidden="true">
                    {formatDuration(unlimited ? elapsed : remaining)}
                  </div>
                  <div className="flex justify-between gap-2 text-[9px] text-purple-400 font-semibold" aria-hidden="true">
                    {unlimited ? <span>זמן שנוצל</span> : <><span>נותר</span><span>נוצל {formatDuration(elapsed)}</span></>}
                  </div>
                  {unlimited && typeof session.walletBalance === 'number' && (
                    <div className="mt-1 text-[10px] text-amber-200">יתרה צפויה: {session.walletBalance - Math.ceil(elapsed / 60)} דק׳</div>
                  )}
                  {unlimited && <div className="flex gap-1 mt-2">
                    <button disabled={busyId !== null} onClick={() => control(session, isRunning ? 'pause' : 'resume')} className="px-2 py-1 rounded bg-amber-900 text-amber-100 text-xs">{isRunning ? 'השהה' : 'המשך'}</button>
                    <button disabled={busyId !== null} onClick={() => control(session, 'stop')} className="px-2 py-1 rounded bg-red-900 text-red-100 text-xs">סיים</button>
                  </div>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
};
