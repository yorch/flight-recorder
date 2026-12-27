import fs from 'node:fs';
import path from 'node:path';
import { parsePlan } from '../agent/plan.ts';
import { errorText, HttpError } from '../http-util.ts';
import { RUN_ID_RE } from '../runner/request.ts';
import { atomicWrite, listArtifacts, readJsonFile, readLines } from './files.ts';
import { newRunId } from './form.ts';
import { readProgress } from './progress.ts';
import { type RunnerClient, RunnerError, type RunnerRun } from './runner-client.ts';

/** A run the runner has never heard of is given this long to be picked up before it counts as ended. */
export const UNKNOWN_RUN_GRACE_MS = 60_000;

export interface RunJson {
  status?: string;
  exit_code?: number;
  summary?: string;
  started_at?: string;
  ended_at?: string;
  test?: string;
  steps?: number;
  tokens?: { input?: number; output?: number };
}

interface RequestJson {
  run_id?: string;
  title?: string;
  model?: string;
  requested_model?: string;
  submitted_at?: string;
  form?: { title?: string | null };
}

/** What the runner says about a run: 'unreachable', or its answer (null = it does not know the run). */
export type RunnerView = RunnerRun | null | 'unreachable';

export interface RunState {
  status: string;
  terminal: boolean;
  /** Set only when the run ended without a run.json. */
  ended: { error: string; exit_code: number | null } | null;
}

/**
 * ended.json in the request dir: how a run without a run.json ended, kept because the runner may be
 * down, or have forgotten the run, the next time somebody looks.
 */
interface EndedJson {
  status: string;
  error: string;
  exit_code: number | null;
  log_tail: string | null;
  started_at: string | null;
  ended_at: string | null;
}

/**
 * §16.2 merged state. run.json decides; without it a run has still ended when the runner
 * says so, when it was seen to end before (`saved`), or when a reachable runner does not know
 * a run older than a minute. A live status.json never outranks that: a killed orchestrator
 * leaves it at its last phase.
 */
export function mergeRunState(i: { run?: RunJson; phase?: string; saved?: EndedJson; runner: RunnerView; ageMs: number }): RunState {
  if (i.run) return { status: i.run.status ?? 'ERROR', terminal: true, ended: null };
  const ended = (status: string, error: string, exit_code: number | null = null): RunState => ({
    status,
    terminal: true,
    ended: { error, exit_code },
  });
  if (i.runner && i.runner !== 'unreachable') {
    const code = i.runner.exit_code ?? null;
    if (i.runner.state === 'cancelled')
      return ended('CANCELLED', i.runner.error ?? 'The run was cancelled before it produced a result.', code);
    if (i.runner.state === 'exited') return ended('ERROR', i.runner.error ?? 'The run ended without producing a result.', code);
    return { status: i.phase ?? i.runner.state, terminal: false, ended: null };
  }
  if (i.saved) return ended(i.saved.status, i.saved.error, i.saved.exit_code);
  if (i.runner === null && i.ageMs > UNKNOWN_RUN_GRACE_MS)
    return ended('ERROR', 'The runner has no record of this run and it left no result, so it is no longer running.');
  return { status: i.phase ?? 'submitted', terminal: false, ended: null };
}

const readRun = (art: string): RunJson | undefined => {
  const run = readJsonFile<RunJson>(path.join(art, 'run.json'));
  return run && typeof run === 'object' ? run : undefined;
};

const runIdMs = (id: string): number => Date.parse(id.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-.*$/, '$1-$2-$3T$4:$5:$6Z'));

const REQUEST_SUBDIRS = ['assets', 'control', 'stub'];

export function createRunStore(deps: { dataDir: string; artifactsDir: string; runner: RunnerClient }) {
  const { runner } = deps;
  const requestsDir = path.join(deps.dataDir, 'requests');
  const reqDir = (id: string) => path.join(requestsDir, id);
  const artDir = (id: string) => path.join(deps.artifactsDir, id);

  const requireRunDir = (id: string): string => {
    if (!RUN_ID_RE.test(id)) throw new HttpError(400, 'invalid run id');
    const dir = reqDir(id);
    if (!fs.existsSync(path.join(dir, 'request.json'))) throw new HttpError(404, 'unknown run');
    return dir;
  };

  const runnerView = (id: string): Promise<RunnerView> => runner.status(id).catch(() => 'unreachable' as const);

  /** Reads the artifacts AFTER the runner answered, so a result written in between is never missed. */
  const stateOf = (id: string, view: RunnerView, submittedAt?: string) => {
    const run = readRun(artDir(id));
    const phase = readJsonFile<{ phase?: string }>(path.join(artDir(id), 'status.json'))?.phase;
    const submitted = Date.parse(submittedAt ?? '') || runIdMs(id);
    const saved = run ? undefined : readEnded(id);
    const merged = mergeRunState({ run, phase, saved, runner: view, ageMs: Date.now() - submitted });
    return { run, phase, saved: merged.ended ? saved : undefined, ...merged };
  };

  const endedFile = (id: string) => path.join(reqDir(id), 'ended.json');
  const readEnded = (id: string): EndedJson | undefined => {
    const e = readJsonFile<EndedJson>(endedFile(id));
    return e && typeof e.status === 'string' && typeof e.error === 'string' ? e : undefined;
  };
  /** Keeps what the runner's full answer (`view`, not a list entry) says about a run that ended without a result. */
  const remember = (id: string, view: RunnerView, s: ReturnType<typeof stateOf>): void => {
    if (!s.ended || view === 'unreachable' || (view === null && s.saved)) return;
    const { log_tail = null, started_at = null, ended_at = null } = view ?? {};
    const e: EndedJson = { status: s.status, ...s.ended, log_tail, started_at, ended_at };
    if (JSON.stringify(e) === JSON.stringify(s.saved)) return;
    try {
      atomicWrite(endedFile(id), JSON.stringify(e));
    } catch {
      /* a full or read-only disk: the live answer still holds */
    }
  };

  const state = async (id: string) => {
    const dir = requireRunDir(id);
    const view = await runnerView(id);
    const s = stateOf(id, view, readJsonFile<RequestJson>(path.join(dir, 'request.json'))?.submitted_at);
    remember(id, view, s);
    return s;
  };

  const row = (id: string, view: RunnerView) => {
    const request = readJsonFile<RequestJson>(path.join(reqDir(id), 'request.json'));
    const s = stateOf(id, view, request?.submitted_at);
    const known = view === 'unreachable' ? null : view;
    return {
      run_id: id,
      title: request?.form?.title ?? request?.title ?? s.run?.test ?? null,
      model: request?.requested_model ?? request?.model ?? null,
      submitted_at: request?.submitted_at ?? null,
      runner_state: known?.state ?? null,
      phase: s.phase ?? null,
      status: s.status,
      terminal: s.terminal,
      exit_code: s.run?.exit_code ?? known?.exit_code ?? s.ended?.exit_code ?? null,
      summary: s.run?.summary ?? s.saved?.error ?? s.ended?.error ?? null,
      started_at: s.run?.started_at ?? known?.started_at ?? s.saved?.started_at ?? null,
      ended_at: s.run?.ended_at ?? known?.ended_at ?? s.saved?.ended_at ?? null,
      steps: s.run?.steps ?? null,
      tokens: s.run?.tokens ?? null,
    };
  };

  // Rows of finished runs never change: they are kept, keyed by run.json's mtime, and need no runner call.
  const finished = new Map<string, { mtimeMs: number; row: ReturnType<typeof row> }>();
  const finishedRow = (id: string) => {
    const mtimeMs = fs.statSync(path.join(artDir(id), 'run.json'), { throwIfNoEntry: false })?.mtimeMs;
    if (mtimeMs === undefined) return null;
    const hit = finished.get(id);
    if (hit?.mtimeMs === mtimeMs) return hit.row;
    const r = row(id, 'unreachable');
    if (!r.terminal) return null; // run.json is still being written
    finished.set(id, { mtimeMs, row: r });
    return r;
  };

  const list = async () => {
    let ids: string[] = [];
    try {
      ids = fs.readdirSync(requestsDir).filter((d) => RUN_ID_RE.test(d));
    } catch {
      /* no data dir yet */
    }
    const present = new Set(ids);
    for (const id of finished.keys()) if (!present.has(id)) finished.delete(id);
    const rows = [];
    let runner_reachable: boolean | null = null; // null: no unfinished run, so it was not asked
    const open: string[] = [];
    for (const id of ids) {
      const done = finishedRow(id);
      if (done) rows.push(done);
      else open.push(id);
    }
    if (open.length > 0) {
      const runs = await runner.list().then(
        (l) => new Map(l.map((r) => [r.run_id, r])),
        () => null,
      );
      runner_reachable = runs !== null;
      for (const id of open) {
        const view = runs ? (runs.get(id) ?? null) : 'unreachable';
        let r = row(id, view);
        if (r.terminal && view !== 'unreachable' && !readEnded(id)) {
          await state(id); // list entries carry no reason: fetch it once, and keep it
          r = row(id, view);
        }
        rows.push(r);
      }
    }
    return { runs: rows.sort((a, b) => b.run_id.localeCompare(a.run_id)), runner_reachable };
  };

  const detail = async (id: string) => {
    const dir = requireRunDir(id);
    const art = artDir(id);
    const view = await runnerView(id);
    const known = view === 'unreachable' ? null : view;
    const request = readJsonFile<RequestJson>(path.join(dir, 'request.json'));
    const s = stateOf(id, view, request?.submitted_at);
    remember(id, view, s);
    const events = readLines(path.join(art, 'events.jsonl'));
    // A run that died mid-way has no RUN_END: stop its clock at the end the runner saw, else at its last event.
    const lastEvent = (events.at(-1) as { t_ms?: number } | undefined)?.t_ms;
    const clock = s.terminal ? Date.parse(known?.ended_at ?? s.saved?.ended_at ?? '') || lastEvent : undefined;
    const artifact = (name: string) => readJsonFile<unknown>(path.join(art, name)) ?? null;
    return {
      run_id: id,
      request: request ?? null,
      spec: readJsonFile<unknown>(path.join(dir, 'spec.json')) ?? null,
      display_status: s.status,
      terminal: s.terminal,
      runner_reachable: view !== 'unreachable',
      runner_state: known?.state ?? null,
      runner_error: s.ended?.error ?? known?.error ?? null,
      runner_exit_code: known?.exit_code ?? s.ended?.exit_code ?? null,
      runner_log_tail: known?.log_tail ?? s.saved?.log_tail ?? null,
      status: artifact('status.json'), // raw; the merged one is display_status
      run: s.run ?? null,
      plan: artifact('plan.json'),
      evaluation: artifact('evaluation.json'),
      report: artifact('report.json'),
      events: { count: events.length, tail: events.slice(-5) },
      progress: readProgress(art, clock, events),
      artifacts: listArtifacts(art),
    };
  };

  /** A fresh request dir; ids carry 16 random bits per second, so a collision is retried, never merged. */
  const allocate = (): { id: string; dir: string } => {
    fs.mkdirSync(requestsDir, { recursive: true });
    for (let attempt = 0; ; attempt++) {
      const id = newRunId();
      const dir = reqDir(id);
      try {
        fs.mkdirSync(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 5) continue;
        throw err;
      }
      return { id, dir };
    }
  };

  /**
   * Writes a request dir (`fill` adds the files), then hands it to the runner. A run that
   * certainly did not start leaves nothing behind; one whose fate is unknown is kept.
   */
  const submit = async (request: Record<string, unknown>, fill: (dir: string) => void): Promise<{ run_id: string; state: string }> => {
    const { id, dir } = allocate();
    try {
      for (const sub of REQUEST_SUBDIRS) fs.mkdirSync(path.join(dir, sub));
      fill(dir);
      const body = { ...request, run_id: id, submitted_at: new Date().toISOString() };
      atomicWrite(path.join(dir, 'request.json'), `${JSON.stringify(body, null, 2)}\n`);
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
    try {
      return { run_id: id, state: (await runner.create(id)).state };
    } catch (err) {
      const answered = err instanceof RunnerError && err.httpStatus !== null;
      if (!answered && !(err instanceof RunnerError && !err.delivered)) {
        // No answer: the runner may have accepted it all the same, so ask before deciding.
        const view = await runnerView(id);
        if (view === 'unreachable')
          throw new HttpError(504, `The runner did not confirm run ${id}: ${errorText(err)}. It may still start; check the run list.`);
        if (view) return { run_id: id, state: view.state };
      }
      fs.rmSync(dir, { recursive: true, force: true });
      throw new HttpError(502, `runner refused the run: ${errorText(err)}`);
    }
  };

  const rerun = (id: string) => {
    const from = requireRunDir(id);
    const request = readJsonFile<Record<string, unknown>>(path.join(from, 'request.json'));
    if (!request) throw new HttpError(409, 'the original request cannot be read');
    return submit(request, (dir) => {
      for (const sub of ['assets', 'stub'])
        if (fs.existsSync(path.join(from, sub))) fs.cpSync(path.join(from, sub), path.join(dir, sub), { recursive: true });
      fs.copyFileSync(path.join(from, 'spec.json'), path.join(dir, 'spec.json'));
    });
  };

  const decide = async (id: string, body: unknown, decision: 'approve' | 'reject'): Promise<void> => {
    const dir = requireRunDir(id);
    let plan: unknown;
    if (decision === 'approve' && body && typeof body === 'object' && 'plan' in body) {
      try {
        plan = parsePlan(body.plan);
      } catch (err) {
        throw new HttpError(400, `invalid plan: ${errorText(err, body.plan)}`);
      }
    }
    const { status } = await state(id);
    if (status !== 'awaiting_approval') throw new HttpError(409, `this run is not waiting for approval (status: ${status})`);
    fs.mkdirSync(path.join(dir, 'control'), { recursive: true });
    const file = path.join(dir, 'control', 'approval.json');
    try {
      // Exclusive: the first decision stands. The orchestrator reads a half-written file again.
      fs.writeFileSync(file, JSON.stringify(plan === undefined ? { decision } : { decision, plan }), { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const was = readJsonFile<{ decision?: string }>(file)?.decision === 'reject' ? 'rejected' : 'approved';
      throw new HttpError(409, `this plan was already ${was}`);
    }
  };

  const cancel = async (id: string): Promise<{ state: string }> => {
    requireRunDir(id);
    try {
      return await runner.cancel(id);
    } catch (err) {
      if (err instanceof RunnerError && err.httpStatus === 404)
        throw new HttpError(409, 'the runner has no record of this run, so there is nothing to cancel');
      throw new HttpError(502, `runner cancel failed: ${errorText(err)}`);
    }
  };

  return { artDir, requireRunDir, state, list, detail, submit, rerun, decide, cancel };
}

export type RunStore = ReturnType<typeof createRunStore>;
