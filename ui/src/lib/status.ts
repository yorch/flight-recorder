import type { EgressSummary, RunRow, StatusInfo } from './api.ts';

// Status merge display: the API already merges request → runner → status.json → run.json
// into `row.status`; here we normalise to the §16.3 badge set plus fallbacks.
export const TERMINAL = new Set(['passed', 'failed', 'unverified', 'cancelled', 'error']);
export const KNOWN = new Set([
  'submitted',
  'queued',
  'starting',
  'planning',
  'awaiting_approval',
  'running',
  'evaluating',
  'postprocessing',
  'exited',
  'passed',
  'failed',
  'unverified',
  'cancelled',
  'error',
]);

export interface Badge {
  text: string;
  cls: string; // css class suffix on .badge
  terminal: boolean;
}

export function badgeOf(status: string | null | undefined): Badge {
  const s = (status ?? 'submitted').toLowerCase();
  const cls = KNOWN.has(s) ? s : 'submitted';
  return { text: s.replaceAll('_', ' '), cls, terminal: TERMINAL.has(s) };
}

export const isTerminalRow = (row: Pick<RunRow, 'status' | 'terminal'>): boolean => row.terminal ?? badgeOf(row.status).terminal;

/** One-line meaning of a status that its name does not give away (tooltips). */
export const STATUS_HELP: Record<string, string> = {
  unverified: 'The agent finished, but no recorded check proves every success criterion.',
  error: 'A setup or tool problem stopped the run, so it says nothing about the site under test. Not counted in the pass rate.',
  cancelled: 'Stopped before a verdict: cancelled, plan rejected, approval timed out, or the runner was stopped.',
};

export const RUNNER_DOWN =
  'The runner is not answering, so unfinished runs show their last known state and new runs cannot start. Check that it is running.';

/** Blocked requests by who made them: the pages of the run, or Chrome for itself (updates, sign-in checks). */
export function blockedCounts(e: EgressSummary | null | undefined): { page: number; chrome: number } {
  const sum = (own: boolean) => (e?.denied ?? []).reduce((n, d) => n + (Boolean(d.background) === own ? d.count : 0), 0);
  return { page: sum(false), chrome: sum(true) };
}

export const SHARE_NOTICE =
  'Check before you share: the video and screenshots show whatever was typed into visible fields, including a secret typed into a text field.';

export const EXIT_HELP =
  'Process exit code: 0 passed, 1 failed, 2 error (setup or tool problem), 3 unverified, 4 cancelled. Anything else is an infrastructure failure.';

/** The fresher of two status.json snapshots: the event stream and the poll can each fall behind the other. */
export function newerStatus(a: StatusInfo | null, b: StatusInfo | null): StatusInfo | null {
  if (!a || !b) return a ?? b;
  return Date.parse(b.updated_at) > Date.parse(a.updated_at) ? b : a;
}

/** Virtual status groups usable as a status filter (stat tiles on the runs list). */
export const STATUS_GROUPS: Record<string, { label: string; match: (cls: string) => boolean }> = {
  active: { label: 'in progress', match: (cls) => !TERMINAL.has(cls) },
  attention: { label: 'needs attention', match: (cls) => ['failed', 'error', 'unverified', 'awaiting_approval'].includes(cls) },
};

export function matchesStatus(status: string | null | undefined, want: string): boolean {
  const cls = badgeOf(status).cls;
  return STATUS_GROUPS[want]?.match(cls) ?? cls === want;
}

export const statusLabel = (f: string): string => STATUS_GROUPS[f]?.label ?? f.replaceAll('_', ' ');

export function durationMs(started: string | null, ended: string | null, now = Date.now()): number | null {
  if (!started) return null;
  const ms = (ended ? Date.parse(ended) : now) - Date.parse(started);
  return Number.isNaN(ms) || ms < 0 ? null : ms;
}

export function fmtDuration(started: string | null, ended: string | null, now = Date.now()): string {
  const ms = durationMs(started, ended, now);
  if (ms === null) return '—';
  // Compare against the rounded value so 59.97 s never prints as "60.0s".
  return ms < 59_950 ? `${(ms / 1000).toFixed(1)}s` : fmtElapsed(ms / 1000);
}

const p2 = (n: number) => String(n).padStart(2, '0');
const parsed = (iso: string | null): Date | null => {
  const d = new Date(iso ?? '');
  return Number.isNaN(d.getTime()) ? null : d;
};

export const fmtClock = (d: Date): string => `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;

/** `YYYY-MM-DD HH:MM:SS` in the viewer's time zone (the UTC value goes in a tooltip). */
export function fmtDateTime(iso: string | null): string {
  const d = parsed(iso);
  return d ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${fmtClock(d)}` : '—';
}

export const fmtUtc = (iso: string | null): string | undefined => {
  const s = parsed(iso)?.toISOString();
  return s && `${s.slice(0, 10)} ${s.slice(11, 19)} UTC`;
};

/**
 * Tone language shared by every status mark in the console: one colour per
 * meaning, independent of where the value came from (run status, plan-step
 * outcome, criterion verdict, HTTP class, event status).
 */
export type Tone = 'ok' | 'bad' | 'warn' | 'live' | 'model' | 'idle';
const TONES: Record<string, Tone> = {
  passed: 'ok',
  met: 'ok',
  verified: 'ok',
  done: 'ok',
  ok: 'ok',
  success: 'ok',
  '2xx': 'ok',
  failed: 'bad',
  blocked: 'bad',
  not_met: 'bad',
  error: 'bad',
  high: 'bad',
  '4xx': 'bad',
  '5xx': 'bad',
  awaiting_approval: 'warn',
  unverified: 'warn',
  unclear: 'warn',
  skipped: 'warn',
  interrupted: 'warn',
  medium: 'warn',
  running: 'live',
  starting: 'live',
  postprocessing: 'live',
  '3xx': 'live',
  planning: 'model',
  evaluating: 'model',
  thinking: 'model',
};

export function toneOf(value: string | null | undefined): Tone {
  const v = (value ?? '').trim().toLowerCase().replaceAll(' ', '_');
  return TONES[v] ?? 'idle';
}

/** Elapsed seconds as `42s` / `3m 07s` / `27h 01m 59s`. */
export function fmtElapsed(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return '—';
  const whole = Math.max(0, Math.round(s));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const tail = `${p2(whole % 60)}s`;
  if (h > 0) return `${h}h ${p2(m)}m ${tail}`;
  return m > 0 ? `${m}m ${tail}` : `${whole}s`;
}

/** Compact counts for dense readouts: 950, 12.4k, 3.1M. */
export function fmtCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a < 1000) return String(n);
  if (a < 1_000_000) return `${(n / 1000).toFixed(a < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** `1 step`, `2 steps`, `1 criterion`. */
export const countOf = (n: number, noun: string): string =>
  `${n} ${n !== 1 ? noun : noun === 'criteria' ? 'criterion' : noun.replace(/s$/, '')}`;

export const fmtBytes = (n: number): string =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;

/** Relative age for the run roster: `now`, `45s`, `12m`, `3h`, `2d`. */
export function fmtAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return 'now';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
