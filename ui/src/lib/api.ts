// Control-plane API client (SPEC §16.2). All calls are same-origin relative paths;
// mutations send JSON or multipart bodies — the browser adds the Origin header and
// the server 403s anything else.

import type { Evaluation, Plan } from '../../../src/agent/plan.ts';
import type { EgressSummary, ExpectResult } from '../../../src/report/types.ts';

// Type-only: the schema's own types, erased at build time (no server code in the bundle).
export type { EgressSummary, Evaluation, ExpectResult, Plan };

export interface RunRow {
  run_id: string;
  title: string | null;
  model: string | null;
  submitted_at: string | null;
  runner_state: string | null;
  phase: string | null;
  /** Merged display status; `ERROR` or `CANCELLED` when the run ended without a run.json. */
  status: string;
  terminal?: boolean;
  exit_code: number | null;
  summary: string | null;
  started_at: string | null;
  ended_at: string | null;
  steps: number | null;
  tokens: { input?: number; output?: number } | null;
}

export interface StatusInfo {
  phase: string;
  plan_step: string | null;
  step_id: string | null;
  updated_at: string;
}

export type EvaluationIssue = Evaluation['issues'][number];

export interface RunJson {
  run_id: string;
  test?: string;
  status: string;
  summary?: string;
  exit_code?: number;
  started_at?: string;
  ended_at?: string;
  chrome_version?: string;
  model?: string;
  steps?: number;
  tokens?: { input?: number; output?: number };
  egress?: EgressSummary | null;
  durations?: { raw_s: number | null; final_s: number | null };
}

export interface ReportStep {
  id: string;
  intent: string;
  expected: string;
  outcome: string;
  notes: string | null;
  chapter_start: number | null;
  screenshots: string[];
}
export interface ReportCriterion {
  id: string;
  description: string;
  verified: boolean;
  evaluator_status: string;
  evidence: string;
  screenshots: string[];
  assertions: { step_id: string; label: string; passed: boolean; kind?: string }[];
}
export interface Report {
  run_id: string;
  title: string;
  status: string;
  summary: string;
  /** What the agent claimed; absent in reports from older versions. */
  agent_summary?: string | null;
  expectations?: ExpectResult[] | null;
  model: string;
  start_url: string;
  instructions: string;
  timing: { started_at: string; ended_at: string };
  tokens: { input: number; output: number };
  chrome_version: string;
  egress: EgressSummary | null;
  plan: { title: string; steps: ReportStep[]; criteria: ReportCriterion[] } | null;
  issues: EvaluationIssue[];
  conclusions: string;
  assertions: { step_id: string; label: string; criterion: string | null; passed: boolean }[];
  /** null: this run produced no such file. */
  artifacts: { video: string | null; raw_video: string | null; chapters_vtt: string | null; screenshots: string[] };
}

/** §16.3 live progress snapshot (detail API field + SSE `progress` event). */
export interface LiveStepEntry {
  step_id: string;
  kind: string;
  label: string;
  plan_step: string | null;
  result: 'running' | 'passed' | 'failed' | string;
  error?: string;
}
export interface LiveProgress {
  phase: string | null;
  plan_step: string | null;
  step_id: string | null;
  plan_steps: { id: string; status: string }[];
  steps: LiveStepEntry[];
  latest_screenshot: string | null;
  counters: { elapsed_s: number | null; steps: number; tokens: { input: number; output: number } };
  events: number;
}

/** A run that ended without writing run.json. */
export interface RunEnd {
  status: string;
  error: string | null;
  exit_code: number | null;
  log_tail?: string | null;
}

export interface RunDetail {
  run_id: string;
  request: Record<string, unknown> | null;
  spec: Record<string, unknown> | null;
  /** Merged display status, as in the list rows. */
  display_status: string;
  terminal: boolean;
  runner_reachable?: boolean;
  runner_state: string | null;
  runner_error: string | null;
  runner_exit_code: number | null;
  runner_log_tail: string | null;
  /** status.json: the harness's own phase. */
  status: StatusInfo | null;
  run: RunJson | null;
  plan: Plan | null;
  evaluation: Evaluation | null;
  report: Report | null;
  events: { count: number; tail: unknown[] };
  progress: LiveProgress | null;
  artifacts?: { file: string; bytes: number }[];
}

export interface Chapter {
  id: string;
  title: string;
  status: string;
  start: number;
  end: number;
  plan_step?: string | null;
}
export interface ChaptersFile {
  run_id: string;
  test: string;
  status: string;
  summary?: string;
  duration: number;
  video: string;
  chapters: Chapter[];
}

export interface TimelineEvent {
  seq: number;
  t_ms: number;
  type: string;
  step_id?: string;
  label?: string;
  action?: string;
  mode?: string;
  status?: string;
  error?: string;
  plan_step?: string | null;
  summary?: string;
  run_id?: string;
  test?: string;
  model?: string;
  file?: string;
  video_start_ms?: number;
  [k: string]: unknown;
}

export class ApiError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export const SESSION_ENDED = 'Your session has ended. Reload the page to sign in again.';

/** The sentence shown to a person for any failed call. */
export function errorText(err: unknown): string {
  if (err instanceof TypeError) return 'Cannot reach the server. Check that the console is still running.';
  return err instanceof Error ? err.message : String(err);
}

const NO_REDIRECT = { redirect: 'manual' } as const;

/**
 * Only a login in front of the console answers 401 (the gate) or redirects (Cloudflare Access, to a
 * sign-in page on another site, which following would report as "Cannot reach the server").
 */
function checkSession(res: Response): void {
  if (res.status === 401 || res.type === 'opaqueredirect') throw new ApiError(401, SESSION_ENDED);
}

async function parse(res: Response): Promise<unknown> {
  checkSession(res);
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new ApiError(res.status, body?.error ?? `The server answered with an error (HTTP ${res.status}).`);
  return body;
}

export const GET_TIMEOUT_MS = 10_000;

/** GETs give up after 10 s so a hung request can never stall a poll loop. */
async function getWith<T>(path: string, read: (res: Response) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('The server did not answer within 10 seconds.')), GET_TIMEOUT_MS);
  try {
    return await read(await fetch(path, { ...NO_REDIRECT, signal: ctl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

export const apiGet = <T>(path: string): Promise<T> => getWith(path, async (res) => (await parse(res)) as T);

/** JSON-lines artifact; a truncated line (killed run) is skipped, not fatal. */
export const getJsonLines = <T>(path: string): Promise<T[]> =>
  getWith(path, async (res) => {
    checkSession(res);
    if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
    return (await res.text()).split('\n').flatMap((line) => {
      try {
        return line.trim() ? [JSON.parse(line) as T] : [];
      } catch {
        return [];
      }
    });
  });

export async function apiPost<T>(path: string, body: unknown): Promise<T> {
  return (await parse(
    await fetch(path, {
      ...NO_REDIRECT,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    }),
  )) as T;
}

export async function apiPostForm<T>(path: string, form: FormData): Promise<T> {
  // Content-Type is left to the browser so the multipart boundary is set correctly.
  return (await parse(await fetch(path, { ...NO_REDIRECT, method: 'POST', body: form }))) as T;
}

export const artifactUrl = (runId: string, rel: string): string => `/artifacts/${runId}/${rel}`;

/** Screenshot references arrive as 'screenshots/x.png' or as bare names ('final.png'). */
export const screenshotUrl = (runId: string, ref: string): string =>
  artifactUrl(runId, ref.startsWith('screenshots/') ? ref : `screenshots/${ref}`);
