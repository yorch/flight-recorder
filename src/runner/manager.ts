import fs from 'node:fs';
import path from 'node:path';
import { type DockerExec, type DockerResult, dockerExec } from './docker.ts';
import { agentEgressHosts, loadRunRequest, snapshotRequest } from './request.ts';
import { type RunnerRun, type RunRecord, redactLog, StateStore } from './state.ts';

/**
 * What a restarted runner does with runs that had not started: 'resume' keeps them queued,
 * 'cancel' ends them. This constant is the only switch.
 */
export const QUEUED_ON_RESTART: 'resume' | 'cancel' = 'resume';

export interface ManagerOpts {
  root: string; // repo root: cwd for docker compose and base for relative -f files
  stateDir: string; // private to the runner (§16.1)
  secretsDir: string;
  maxConcurrent: number; // MAX_CONCURRENT_RUNS
  extraComposeFiles: string[]; // e.g. tests/acceptance/compose.fixtures.yml
  env: NodeJS.ProcessEnv; // usually process.env (UPSTREAM_*, CHROME_WEBGL, SITES_LOG_DIR passthrough)
  exec?: DockerExec; // injectable for tests
  cancelGraceMs?: number; // default 30_000 (§16.1)
  downRetryMs?: number; // default 2_000, doubled per attempt
  queuedOnRestart?: 'resume' | 'cancel';
  log?: (msg: string) => void;
}

const DOWN_ATTEMPTS = 3;
const CHROME_NOISE = /dbus|org\.freedesktop/i; // what a healthy Chrome complains about in a container without a desktop

/** Creates `dir` with `mode`. A directory someone else owns is fine as long as it already has that mode. */
function sharedDir(dir: string, mode: number): string {
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.chmodSync(dir, mode);
  } catch (err) {
    if ((fs.statSync(dir).mode & 0o777) !== (mode & 0o777)) {
      throw new Error(`cannot make ${dir} writable for the containers; fix its owner: sudo chown -R "$(id -u)" ${dir}`, { cause: err });
    }
  }
  return dir;
}

/**
 * §16.1: the artifacts root must be writable by the container's `node` user
 * (uid 1000) so it can create its own run directory (§9 requires a fresh one),
 * while the host directory belongs to whoever launched the run. Docker Desktop's
 * permissive mounts hide this; Linux hosts need the mode change.
 */
export const prepareArtifactRoot = (root: string): string => sharedDir(path.join(root, 'artifacts'), 0o777);

/** §16.1: the ui container (uid 1000) creates the request directories; sticky, so only their owner can replace them. */
export const prepareRequestRoot = (dataDir: string): string => sharedDir(path.join(dataDir, 'requests'), 0o1777);

/**
 * §16.1 run overlay: the validated request copy at /run-input, control dir at /control, and only the secret
 * files the run needs. Everything is read-only. JSON is YAML, and it quotes any path; `$` is compose's own escape.
 */
export function composeOverlay(o: {
  inputDir: string;
  controlDir: string;
  secretsMount: string;
  secretFiles: Record<string, string>;
}): string {
  const bind = (source: string, target: string) => ({
    type: 'bind',
    source: source.replaceAll('$', '$$$$'),
    target,
    read_only: true,
    bind: { create_host_path: false },
  });
  return `${JSON.stringify(
    {
      services: {
        orchestrator: {
          volumes: [
            bind(o.inputDir, '/run-input'),
            bind(o.controlDir, '/control'),
            bind(o.secretsMount, '/run/secrets'), // replaces the base file's mount of all of ./secrets
            ...Object.entries(o.secretFiles).map(([name, file]) => bind(file, `/run/secrets/${name}`)),
          ],
          environment: { CONTROL_DIR: '/control' },
        },
        proxy: { volumes: [bind(path.join(o.inputDir, 'spec.json'), '/run-input/spec.json')] },
      },
    },
    null,
    2,
  )}\n`;
}

interface Tracked {
  rec: RunRecord;
  startAbort: AbortController; // stops `up` (and its image build)
  settled: boolean; // the orchestrator has finished: too late to cancel
  forceTimer?: NodeJS.Timeout;
  forced?: Promise<unknown>;
  done: Promise<void>;
}

const isFinished = (r: RunRecord) => r.state === 'exited' || r.state === 'cancelled';
const now = () => new Date().toISOString();
const text = (r: DockerResult) => [r.stdout, r.stderr].filter(Boolean).join('\n');

/** §16.1 FIFO queue + per-run docker compose lifecycle (up -d → wait → down -v), persisted in the state directory. */
export class RunManager {
  private readonly queue: Tracked[] = [];
  private readonly runs = new Map<string, Tracked>();
  private readonly exec: DockerExec;
  private readonly store: StateStore;
  private readonly opts: ManagerOpts;
  private readonly log: (msg: string) => void;
  private active = 0;
  private closing = false;
  private lastCreated = 0;

  constructor(opts: ManagerOpts) {
    this.opts = opts;
    this.exec = opts.exec ?? dockerExec(opts.root);
    this.store = new StateStore(opts.stateDir);
    this.log = opts.log ?? ((msg) => console.error(`runner: ${msg}`));
  }

  status(runId: string): RunnerRun | null {
    const t = this.runs.get(runId);
    return t ? { ...this.view(t.rec), error: t.rec.error, log_tail: this.store.logTail(runId) } : null;
  }

  list(): RunnerRun[] {
    return [...this.runs.values()].map((t) => this.view(t.rec));
  }

  /** Snapshots, validates and enqueues the request in `dir`. Throws RequestError for a bad one; a known id is a no-op. */
  submit(runId: string, dir: string): RunnerRun {
    if (this.closing) throw new Error('runner is shutting down');
    const existing = this.status(runId);
    if (existing) return existing;
    try {
      const input = this.store.file(runId, 'input');
      snapshotRequest(dir, input);
      const req = loadRunRequest(input, runId, this.opts.secretsDir);
      // What was validated is what the containers read, defaults included.
      fs.writeFileSync(path.join(input, 'spec.json'), `${JSON.stringify(req.spec, null, 2)}\n`);
      this.lastCreated = Math.max(Date.now(), this.lastCreated + 1); // strictly increasing: FIFO order survives a restart
      const rec: RunRecord = {
        run_id: runId,
        state: 'queued',
        exit_code: null,
        error: null,
        created_at: new Date(this.lastCreated).toISOString(),
        started_at: null,
        ended_at: null,
        dir,
        model: req.model,
        provider: req.provider,
        secrets: req.secrets,
        cancel_requested: false,
        needs_down: false,
      };
      this.store.save(rec);
      this.queue.push(this.track(rec));
    } catch (err) {
      this.store.remove(runId);
      throw err;
    }
    this.pump();
    return this.status(runId) as RunnerRun;
  }

  /**
   * Startup reconciliation: queued runs follow QUEUED_ON_RESTART; a run the previous runner left behind is
   * finalised, and its containers are removed before their slot is reused. Compose projects without a record
   * here (scripts/run-test.sh uses the same names) are left alone.
   */
  recover(): void {
    for (const rec of this.store.loadAll(this.log)) {
      const t = this.track(rec);
      if (rec.state === 'queued') {
        if ((this.opts.queuedOnRestart ?? QUEUED_ON_RESTART) === 'resume') this.queue.push(t);
        else this.finish(t, 'cancelled', 'The runner restarted before this run could start.');
      } else if (!isFinished(rec)) {
        this.log(`run ${rec.run_id} was interrupted by a runner restart`);
        const why = rec.error ?? 'The runner stopped while this run was in progress.';
        // Its orchestrator may still be alive: removing the containers ends it, and its run.json should say why.
        if (rec.needs_down && !rec.cancel_requested) this.requestStop(t, why);
        this.finish(t, rec.cancel_requested ? 'cancelled' : 'exited', why);
      }
      if (rec.needs_down) {
        this.active += 1;
        t.done = this.teardown(t).finally(() => this.release());
      }
    }
    this.pump();
  }

  /** §16.1: queued → removed; starting → `up` aborted; running → control/cancel + force down after the grace period. */
  cancel(runId: string): 'cancelled' | 'cancelling' | 'unknown' | 'finished' {
    const t = this.runs.get(runId);
    if (!t) return 'unknown';
    if (t.settled || isFinished(t.rec)) return 'finished';
    if (t.rec.cancel_requested) return 'cancelling';
    t.rec.cancel_requested = true;
    if (t.rec.state === 'queued') {
      this.queue.splice(this.queue.indexOf(t), 1);
      this.finish(t, 'cancelled', null);
      return 'cancelled';
    }
    this.save(t);
    if (t.rec.state === 'starting') {
      t.startAbort.abort();
      return 'cancelling';
    }
    const grace = this.requestStop(t, t.rec.error ?? '') ? (this.opts.cancelGraceMs ?? 30_000) : 0;
    t.forceTimer = setTimeout(() => {
      t.forced = this.compose(t, ['down', '-v', '--remove-orphans']).catch(() => {}); // unblocks `docker wait`; lifecycle() tears down properly
    }, grace);
    return 'cancelling';
  }

  /** Asks the orchestrator to stop; `why` ends up in run.json (empty: the user cancelled). False when it cannot be asked. */
  private requestStop(t: Tracked, why: string): boolean {
    try {
      const control = path.join(t.rec.dir, 'control');
      if (!fs.lstatSync(control).isDirectory()) throw new Error('control is not a directory');
      fs.writeFileSync(path.join(control, 'cancel'), why, { flag: 'wx' }); // exclusive: never follows a planted link
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return true;
      this.log(`run ${t.rec.run_id}: could not write control/cancel, stopping its containers now: ${String(err)}`);
      return false;
    }
  }

  /** Runner shutdown: cancel everything in flight and wait for the lifecycles to settle. */
  async shutdown(): Promise<void> {
    this.closing = true;
    if ((this.opts.queuedOnRestart ?? QUEUED_ON_RESTART) === 'cancel') for (const t of [...this.queue]) this.cancel(t.rec.run_id);
    for (const t of this.runs.values()) {
      if (t.settled || t.rec.cancel_requested || (t.rec.state !== 'starting' && t.rec.state !== 'running')) continue;
      t.rec.error = 'The runner was stopped while this run was in progress.';
      this.cancel(t.rec.run_id);
    }
    await Promise.allSettled([...this.runs.values()].map((t) => t.done));
  }

  private view(r: RunRecord): RunnerRun {
    const { run_id, state, exit_code, created_at, started_at, ended_at } = r;
    return { run_id, state, exit_code, error: null, log_tail: null, created_at, started_at, ended_at };
  }

  private track(rec: RunRecord): Tracked {
    const t: Tracked = { rec, startAbort: new AbortController(), settled: false, done: Promise.resolve() };
    this.runs.set(rec.run_id, t);
    return t;
  }

  private save(t: Tracked): void {
    try {
      this.store.save(t.rec);
    } catch (err) {
      this.log(`run ${t.rec.run_id}: could not save its state: ${String(err)}`);
    }
  }

  private finish(t: Tracked, state: 'exited' | 'cancelled', error: string | null): void {
    Object.assign(t.rec, { state, error, ended_at: now() });
    this.save(t);
    if (!t.rec.needs_down) this.dropWorkFiles(t);
  }

  private pump(): void {
    while (!this.closing && this.active < this.opts.maxConcurrent && this.queue.length > 0) {
      const t = this.queue.shift() as Tracked;
      this.active += 1;
      t.done = this.lifecycle(t).finally(() => this.release());
    }
  }

  private release(): void {
    this.active -= 1;
    this.pump();
  }

  private compose(t: Tracked, sub: string[], signal?: AbortSignal): Promise<DockerResult> {
    const overlay = this.store.file(t.rec.run_id, 'compose.run.yml');
    const files = ['docker-compose.yml', overlay, ...this.opts.extraComposeFiles].flatMap((f) => ['-f', f]);
    const env = this.opts.env;
    return this.exec(
      ['compose', ...files, '-p', `run-${t.rec.run_id}`, ...sub],
      {
        ...env,
        RUN_ID: t.rec.run_id,
        TEST_FILE: '/run-input/spec.json',
        AGENT_MODEL: t.rec.model,
        AGENT_EGRESS_HOSTS: env.AGENT_EGRESS_HOSTS ?? agentEgressHosts(t.rec.provider),
        UPSTREAM_PROXY: env.UPSTREAM_PROXY ?? '',
        UPSTREAM_BYPASS: env.UPSTREAM_BYPASS ?? '',
        CHROME_WEBGL: env.CHROME_WEBGL ?? '0',
      },
      signal,
    );
  }

  private writeOverlay(t: Tracked): void {
    const { run_id, dir, secrets } = t.rec;
    const secretsMount = this.store.file(run_id, 'secrets');
    fs.mkdirSync(secretsMount, { recursive: true });
    const secretFiles: Record<string, string> = {};
    for (const name of secrets) {
      fs.writeFileSync(path.join(secretsMount, name), ''); // mount point for the real file
      secretFiles[name] = fs.realpathSync(path.join(this.opts.secretsDir, name));
    }
    fs.writeFileSync(
      this.store.file(run_id, 'compose.run.yml'),
      composeOverlay({ inputDir: this.store.file(run_id, 'input'), controlDir: path.join(dir, 'control'), secretsMount, secretFiles }),
    );
  }

  private dropWorkFiles(t: Tracked): void {
    for (const f of ['input', 'secrets', 'compose.run.yml']) fs.rmSync(this.store.file(t.rec.run_id, f), { recursive: true, force: true });
  }

  /** `down -v` is idempotent. A failure is retried here and, because needs_down stays set, at the next runner start. */
  private async teardown(t: Tracked): Promise<void> {
    let problem = '';
    for (let i = 0; i < DOWN_ATTEMPTS; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, (this.opts.downRetryMs ?? 2_000) * 2 ** (i - 1)));
      try {
        const r = await this.compose(t, ['down', '-v', '--remove-orphans']);
        if (r.code === 0) {
          t.rec.needs_down = false;
          this.save(t);
          this.dropWorkFiles(t);
          return;
        }
        problem = this.redact(r.stderr.trim().split('\n').at(-1) ?? '');
      } catch (err) {
        problem = String(err);
      }
    }
    this.log(`run ${t.rec.run_id}: containers could not be removed (will retry when the runner restarts): ${problem}`);
  }

  private redact(s: string): string {
    return redactLog(s, this.opts.secretsDir);
  }

  /** Returns the user-facing sentence for a run that ended abnormally, after saving the docker output that explains it. */
  private async explain(t: Tracked, up: DockerResult): Promise<string | null> {
    const { run_id, exit_code: code } = t.rec;
    let out = text(up);
    let error: string | null = null;
    if (up.code !== 0) {
      const last = this.redact(up.stderr).trim().split('\n').at(-1)?.slice(0, 300);
      error = `Docker could not start this run (exit code ${up.code})${last ? `: ${last}` : '.'}`;
    } else {
      // The orchestrator says why a run ended, so its lines come last, where the tail shown to people is cut.
      const logs = async (tail: string, ...services: string[]) => {
        const r = await this.compose(t, ['logs', '--no-color', '--tail', tail, ...services]).catch(() => null);
        return r ? text(r).trimEnd() : '';
      };
      const others = (await logs('100', 'proxy', 'browser')).split('\n').filter((l) => !CHROME_NOISE.test(l));
      out = `${[...others.slice(-40), await logs('200', 'orchestrator')].join('\n').trim()}\n`;
      if (code === 2) error = 'The test harness failed (exit code 2).';
      else if (code === null) error = 'Docker lost track of this run before it finished.';
      else if (code === 137) error = 'The run was killed (exit code 137), possibly because the machine ran out of memory.';
      else if (code > 4) error = `The run stopped unexpectedly (exit code ${code}).`;
    }
    this.store.writeLog(run_id, this.redact(out));
    return error;
  }

  private async lifecycle(t: Tracked): Promise<void> {
    const { rec } = t;
    let error: string | null = null;
    try {
      this.writeOverlay(t);
      prepareArtifactRoot(this.opts.root);
      Object.assign(rec, { state: 'starting', started_at: now(), needs_down: true });
      this.save(t);
      const up = await this.compose(t, ['up', '--build', '-d'], t.startAbort.signal);
      if (rec.cancel_requested) return; // `up` was aborted, or finished just before it could be
      if (up.code === 0) {
        rec.state = 'running';
        this.save(t);
        // -a: a run that already exited must still report its own exit code
        const cid = (await this.compose(t, ['ps', '-a', '-q', 'orchestrator'])).stdout.trim();
        const code = cid ? Number.parseInt((await this.exec(['wait', cid], this.opts.env)).stdout.trim(), 10) : Number.NaN;
        rec.exit_code = Number.isNaN(code) ? null : code;
      } else {
        rec.exit_code = up.code;
      }
      t.settled = true;
      if (rec.exit_code !== 0 && !rec.cancel_requested) error = await this.explain(t, up);
    } catch (err) {
      rec.exit_code ??= 1;
      error = this.redact(`The runner could not run this test: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      t.settled = true;
      clearTimeout(t.forceTimer);
      await t.forced;
      if (error) this.log(`run ${rec.run_id}: ${error}`);
      if (rec.needs_down) await this.teardown(t);
      this.finish(t, rec.cancel_requested ? 'cancelled' : 'exited', rec.error ?? error);
    }
  }
}
