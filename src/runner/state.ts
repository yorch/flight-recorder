import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isReservedSecret } from '../reserved-secrets.ts';
import { _resetSecrets, loadSecrets, redact } from '../secrets.ts';
import type { Provider } from './request.ts';

export type RunState = 'queued' | 'starting' | 'running' | 'exited' | 'cancelled';

/** GET /runs/:id. `error` and `log_tail` are null in the list. */
export interface RunnerRun {
  run_id: string;
  state: RunState;
  exit_code: number | null;
  error: string | null;
  log_tail: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
}

/** <stateDir>/<run_id>/state.json: what a restarted runner needs to resume, finalise or tear down a run. */
export interface RunRecord extends Omit<RunnerRun, 'log_tail'> {
  dir: string; // request directory in ./data (control/ lives there)
  model: string;
  provider: Provider;
  secrets: string[];
  cancel_requested: boolean;
  needs_down: boolean; // containers may exist: `down -v` has not succeeded yet
}

const KEEP_FINISHED = 500;
const LOG_TAIL_CHARS = 8000;

/** §16.1: the runner's private directory (mode 0700, never mounted into the ui container). */
export class StateStore {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.chmodSync(root, 0o700);
  }

  file(runId: string, name = ''): string {
    return path.join(this.root, runId, name);
  }

  save(rec: RunRecord): void {
    const file = this.file(rec.run_id, 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  remove(runId: string): void {
    fs.rmSync(this.file(runId), { recursive: true, force: true });
  }

  /** Every readable record, oldest first; old finished runs are pruned. */
  loadAll(warn: (msg: string) => void): RunRecord[] {
    const all: RunRecord[] = [];
    for (const e of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      try {
        all.push(JSON.parse(fs.readFileSync(this.file(e.name, 'state.json'), 'utf8')) as RunRecord);
      } catch (err) {
        warn(`ignoring unreadable state of ${e.name}: ${String(err)}`);
      }
    }
    all.sort((a, b) => a.created_at.localeCompare(b.created_at));
    const finished = all.filter((r) => r.ended_at && !r.needs_down);
    const drop = new Set(finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED)));
    for (const r of drop) this.remove(r.run_id);
    return all.filter((r) => !drop.has(r));
  }

  writeLog(runId: string, text: string): void {
    fs.writeFileSync(this.file(runId, 'runner.log'), text, { mode: 0o600 });
  }

  logTail(runId: string): string | null {
    try {
      return fs.readFileSync(this.file(runId, 'runner.log'), 'utf8').slice(-LOG_TAIL_CHARS) || null;
    } catch {
      return null;
    }
  }

  /** One runner per state directory: a second one would tear down the first one's runs. */
  lock(): void {
    const file = path.join(this.root, 'runner.pid');
    const pid = Number.parseInt(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', 10);
    if (pid && pid !== process.pid && isRunner(pid)) {
      throw new Error(`another runner (pid ${pid}) already uses ${this.root}; stop it, or set RUNNER_STATE_DIR to a different directory`);
    }
    fs.writeFileSync(file, `${process.pid}\n`, { mode: 0o600 });
  }
}

/** A pid file can outlive its process, and the pid can be reused: check what it runs now. */
function isRunner(pid: number): boolean {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes('runner');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'; // no `ps` here: assume the worst
  }
}

/** Redacts every value in the secrets directory, platform keys included, from docker output. */
export function redactLog(text: string, secretsDir: string): string {
  try {
    const names = fs.readdirSync(secretsDir).filter((n) => /^[A-Za-z0-9_]+$/.test(n) && fs.statSync(path.join(secretsDir, n)).isFile());
    let out = text;
    for (const n of names.filter(isReservedSecret)) {
      const value = fs.readFileSync(path.join(secretsDir, n), 'utf8').trim();
      if (value) out = out.replaceAll(value, () => `{{secret:${n}}}`);
    }
    loadSecrets(
      names.filter((n) => !isReservedSecret(n)),
      secretsDir,
    );
    return redact(out);
  } catch {
    return '(log withheld: the secrets directory could not be read, so it could not be redacted)';
  } finally {
    _resetSecrets();
  }
}
