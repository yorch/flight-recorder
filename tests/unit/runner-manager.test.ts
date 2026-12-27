import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitHostPort } from '../../src/host-port.ts';
import { type DockerExec, type DockerResult, dockerExec } from '../../src/runner/docker.ts';
import { composeOverlay, type ManagerOpts, prepareRequestRoot, RunManager } from '../../src/runner/manager.ts';
import { RequestError } from '../../src/runner/request.ts';
import { type RunRecord, redactLog, StateStore } from '../../src/runner/state.ts';

const REPO = path.join(import.meta.dirname, '../..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'runner-mgr-'));
const ok = (stdout = '', stderr = '', code = 0): DockerResult => ({ code, stdout, stderr });
const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for: ${what}`);
};
const id = (n: number) => `20261226-000000-000${n}`;

/** A fake docker: `up` succeeds, `wait` blocks until end(id, code). Handlers override single subcommands. */
function harness(over: Partial<ManagerOpts> = {}, handlers: Record<string, DockerExec> = {}) {
  const dirs = { data: tmp(), root: tmp(), stateDir: tmp(), secretsDir: tmp() };
  const calls: string[] = []; // "<sub> <run_id>"
  const argv: string[][] = [];
  const waits = new Map<string, (r: DockerResult) => void>();
  const exec: DockerExec = async (args, env, signal) => {
    const sub = args[0] === 'wait' ? 'wait' : (['up', 'ps', 'down', 'logs'].find((s) => args.includes(s)) ?? '?');
    const run = args[0] === 'wait' ? args[1].replace('cid-', '') : String(env.RUN_ID);
    calls.push(`${sub} ${run}`);
    argv.push(args);
    if (handlers[sub]) return handlers[sub](args, env, signal);
    if (sub === 'ps') return ok(`cid-${run}\n`);
    if (sub === 'wait') return new Promise((r) => waits.set(run, r));
    return ok();
  };
  const make = (o: Partial<ManagerOpts> = {}) =>
    new RunManager({
      ...{ root: dirs.root, stateDir: dirs.stateDir, secretsDir: dirs.secretsDir, maxConcurrent: 1, extraComposeFiles: [], env: {} },
      ...{ exec, downRetryMs: 1, cancelGraceMs: 30, log: () => {} },
      ...over,
      ...o,
    });
  const m = make();
  const request = (runId: string, spec: object = {}) => {
    const dir = path.join(dirs.data, 'requests', runId);
    fs.mkdirSync(path.join(dir, 'control'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), JSON.stringify({ run_id: runId, model: 'stub//x.json' }));
    fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ name: 't', start_url: 'http://app.test', goal: 'g', ...spec }));
    return dir;
  };
  const submit = (runId: string, mgr = m) => mgr.submit(runId, request(runId));
  const end = async (runId: string, code: number) => {
    await until(() => waits.has(runId), `docker wait ${runId}`);
    waits.get(runId)?.(ok(`${code}\n`));
  };
  const state = (runId: string, mgr = m) => mgr.status(runId)?.state;
  const count = (call: string) => calls.filter((c) => c === call).length;
  return { ...dirs, m, make, calls, argv, request, submit, end, state, count };
}

describe('RunManager queue (§16.1)', () => {
  it('honours maxConcurrent, promotes in FIFO order when a run finishes, and always runs down -v', async () => {
    const h = harness({ maxConcurrent: 2 });
    for (const n of [1, 2, 3, 4]) h.submit(id(n));
    await until(() => h.state(id(1)) === 'running' && h.state(id(2)) === 'running', 'two running');
    assert.deepEqual([h.state(id(3)), h.state(id(4))], ['queued', 'queued']);
    await h.end(id(2), 0);
    await until(() => h.state(id(3)) === 'running', 'the third to be promoted');
    assert.equal(h.state(id(4)), 'queued');
    assert.ok(h.calls.indexOf(`down ${id(2)}`) < h.calls.indexOf(`up ${id(3)}`), 'torn down before its slot is reused');
    await h.end(id(1), 1);
    await until(() => h.state(id(4)) === 'running', 'the fourth to be promoted');
    await h.end(id(3), 0);
    await h.end(id(4), 0);
    await until(() => [1, 2, 3, 4].every((n) => h.state(id(n)) === 'exited'), 'all finished');
    for (const n of [1, 2, 3, 4]) assert.equal(h.count(`down ${id(n)}`), 1);
    assert.ok(h.argv.filter((a) => a.includes('down')).every((a) => a.includes('-v')));
    assert.equal(h.m.status(id(1))?.exit_code, 1);
    assert.equal(h.m.status(id(1))?.error, null); // a failed test is not a runner error
  });

  it('never starts a cancelled queued run', async () => {
    const h = harness();
    for (const n of [1, 2, 3]) h.submit(id(n));
    assert.equal(h.m.cancel(id(2)), 'cancelled');
    await h.end(id(1), 0);
    await until(() => h.state(id(3)) === 'running', 'the third to run');
    assert.equal(h.count(`up ${id(2)}`), 0);
    assert.ok(h.m.status(id(2))?.ended_at);
    await h.end(id(3), 0);
  });
});

describe('RunManager cancel and teardown (§16.1)', () => {
  it('aborts `up` when cancelled during the build, then tears down after it stopped (SRV-1)', async () => {
    const order: string[] = [];
    const h = harness(
      {},
      {
        up: (_a, _e, signal) =>
          new Promise((r) => {
            const stop = () => {
              order.push('up ended');
              r(ok('', '', 130));
            };
            signal?.addEventListener('abort', () => setTimeout(stop, 60));
          }),
        down: async () => {
          order.push('down');
          return ok();
        },
      },
    );
    h.submit(id(1));
    assert.equal(h.state(id(1)), 'starting');
    assert.equal(h.m.cancel(id(1)), 'cancelling');
    await until(() => h.state(id(1)) === 'cancelled', 'cancelled');
    assert.deepEqual(order, ['up ended', 'down']);
    assert.equal(h.count(`ps ${id(1)}`), 0);
  });

  it('forces the containers down after the grace period, and tears down again afterwards', async () => {
    let release: (r: DockerResult) => void = () => {};
    const down: DockerExec = async () => {
      release(ok('137\n'));
      return ok();
    };
    const h = harness({}, { wait: () => new Promise((r) => (release = r)), down });
    const dir = h.request(id(1));
    h.m.submit(id(1), dir);
    await until(() => h.state(id(1)) === 'running', 'running');
    h.m.cancel(id(1));
    assert.equal(fs.readFileSync(path.join(dir, 'control', 'cancel'), 'utf8'), ''); // empty: the user asked
    assert.equal(h.count(`down ${id(1)}`), 0);
    await until(() => h.state(id(1)) === 'cancelled', 'cancelled');
    assert.equal(h.count(`down ${id(1)}`), 2);
  });

  it('keeps the result of a run that is cancelled during its final teardown (SRV-23)', async () => {
    let finishDown: (r: DockerResult) => void = () => {};
    const h = harness({}, { down: () => new Promise((r) => (finishDown = r)) });
    h.submit(id(1));
    await h.end(id(1), 0);
    await until(() => h.count(`down ${id(1)}`) === 1, 'down');
    assert.equal(h.m.cancel(id(1)), 'finished');
    finishDown(ok());
    await until(() => h.state(id(1)) === 'exited', 'exited');
    assert.equal(h.m.status(id(1))?.exit_code, 0);
  });

  it('retries a failing down, and the next runner tries again (SRV-14)', async () => {
    let broken = true;
    const h = harness({}, { down: async () => (broken ? ok('', 'daemon is busy', 1) : ok()) });
    h.submit(id(1));
    await h.end(id(1), 0);
    await until(() => h.state(id(1)) === 'exited', 'exited');
    assert.equal(h.count(`down ${id(1)}`), 3);
    broken = false;
    const next = h.make();
    next.recover();
    await until(() => h.count(`down ${id(1)}`) === 4, 'down by the next runner');
    assert.equal(h.state(id(1), next), 'exited');
    await until(() => !fs.existsSync(path.join(h.stateDir, id(1), 'compose.run.yml')), 'work files removed');
    const third = h.make();
    third.recover();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.count(`down ${id(1)}`), 4);
  });
});

describe('RunManager errors (SRV-6, SRV-7)', () => {
  it('ignores docker warnings on stderr', async () => {
    const h = harness({}, { ps: async (_a, e) => ok(`cid-${e.RUN_ID}\n`, 'WARNING: config.json unreadable') });
    h.submit(id(1));
    await h.end(id(1), 3);
    await until(() => h.state(id(1)) === 'exited', 'exited');
    assert.ok(h.argv.some((a) => a[0] === 'wait' && a[1] === `cid-${id(1)}`));
    assert.equal(h.m.status(id(1))?.exit_code, 3);
  });

  it('explains a launch failure, redacted, in the single-run view only', async () => {
    const h = harness({}, { up: async () => ok('', 'pulling\nCannot connect with hunter22 and sk-key', 1) });
    fs.writeFileSync(path.join(h.secretsDir, 'PW'), 'hunter22\n');
    fs.writeFileSync(path.join(h.secretsDir, 'OPENAI_API_KEY'), 'sk-key\n');
    h.submit(id(1));
    await until(() => h.state(id(1)) === 'exited', 'exited');
    const r = h.m.status(id(1));
    const last = 'Cannot connect with {{secret:PW}} and {{secret:OPENAI_API_KEY}}';
    assert.equal(r?.error, `Docker could not start this run (exit code 1): ${last}`);
    assert.equal(r?.log_tail, `pulling\n${last}`);
    assert.equal(r?.exit_code, 1);
    assert.deepEqual([h.m.list()[0].error, h.m.list()[0].log_tail], [null, null]);
    assert.equal(fs.statSync(path.join(h.stateDir, id(1), 'runner.log')).mode & 0o777, 0o600);
  });

  it('saves the container logs of a failed run before removing the containers', async () => {
    const noise = 'browser | [1:1:ERROR:dbus/bus.cc(408)] Failed to connect to the bus\n'.repeat(200);
    const logs: DockerExec = async (args) => ok(args.includes('orchestrator') ? 'orchestrator | boom' : `${noise}browser | crashed\n`);
    const h = harness({}, { logs });
    h.submit(id(1));
    await h.end(id(1), 2);
    await until(() => h.state(id(1)) === 'exited', 'exited');
    assert.ok(h.calls.indexOf(`logs ${id(1)}`) < h.calls.indexOf(`down ${id(1)}`));
    assert.equal(h.m.status(id(1))?.log_tail, 'browser | crashed\norchestrator | boom\n');
    assert.match(h.m.status(id(1))?.error ?? '', /harness failed/);
  });

  it('reports a missing docker binary', async () => {
    const h = harness({ exec: dockerExec(tmp(), 'no-such-docker') });
    h.submit(id(1));
    await until(() => h.state(id(1)) === 'exited', 'exited');
    assert.match(h.m.status(id(1))?.error ?? '', /could not run this test: .*no-such-docker/);
  });

  it('withholds a log it cannot redact', () => assert.match(redactLog('x', '/no/such/dir'), /withheld/));
});

describe('RunManager restart (SRV-3)', () => {
  const crashed = async () => {
    const h = harness();
    for (const n of [1, 2, 3]) h.submit(id(n));
    await until(() => h.state(id(1)) === 'running', 'running');
    return h; // abandoned, as if SIGKILLed: only the state directory survives
  };

  it('finalises an interrupted run, removes its containers first, and resumes the queue in order', async () => {
    const h = await crashed();
    const next = h.make({ queuedOnRestart: 'resume' });
    next.recover();
    const r = next.status(id(1));
    assert.equal(r?.state, 'exited');
    assert.match(r?.error ?? '', /runner stopped while this run was in progress/);
    assert.ok(r?.ended_at);
    const note = path.join(h.data, 'requests', id(1), 'control', 'cancel');
    assert.match(fs.readFileSync(note, 'utf8'), /runner stopped/); // so that its run.json can say why
    await until(() => h.state(id(2), next) === 'running', 'the second to resume');
    assert.equal(h.state(id(3), next), 'queued');
    assert.ok(h.calls.indexOf(`down ${id(1)}`) < h.calls.indexOf(`up ${id(2)}`));
    await h.end(id(2), 0);
    await until(() => h.state(id(3), next) === 'running', 'the third to resume');
  });

  it('can end queued runs instead (policy)', async () => {
    const h = await crashed();
    const next = h.make({ queuedOnRestart: 'cancel' });
    next.recover();
    assert.deepEqual([h.state(id(2), next), h.state(id(3), next)], ['cancelled', 'cancelled']);
    assert.match(next.status(id(2))?.error ?? '', /restarted before/);
  });

  it('a graceful shutdown cancels running runs and leaves queued ones for the next runner', async () => {
    const h = harness({ queuedOnRestart: 'resume' });
    h.submit(id(1));
    h.submit(id(2));
    await until(() => h.state(id(1)) === 'running', 'running');
    const down = h.m.shutdown();
    await h.end(id(1), 4);
    await down;
    assert.equal(h.state(id(1)), 'cancelled');
    assert.match(h.m.status(id(1))?.error ?? '', /runner was stopped/);
    assert.match(fs.readFileSync(path.join(h.data, 'requests', id(1), 'control', 'cancel'), 'utf8'), /runner was stopped/);
    assert.equal(h.count(`up ${id(2)}`), 0);
    const next = h.make();
    next.recover();
    assert.equal(h.state(id(1), next), 'cancelled');
    await until(() => h.state(id(2), next) === 'running', 'the queued run to resume');
  });

  it('prunes old finished runs and skips unreadable state', () => {
    const store = new StateStore(tmp());
    const rec = (n: number) =>
      ({ run_id: `r${n}`, state: 'exited', created_at: new Date(n).toISOString(), ended_at: 'x', needs_down: n === 0 }) as RunRecord;
    for (let n = 0; n < 503; n++) store.save(rec(n));
    fs.mkdirSync(path.join(store.root, 'broken'));
    const warnings: string[] = [];
    const left = store.loadAll((w) => warnings.push(w));
    assert.equal(left.length, 501);
    assert.ok(left.some((r) => r.run_id === 'r0') && !left.some((r) => r.run_id === 'r1'));
    assert.equal(fs.existsSync(path.join(store.root, 'r1')), false);
    assert.equal(warnings.length, 1);
  });

  it('allows one live runner per state directory', async () => {
    const store = new StateStore(tmp());
    const pidFile = path.join(store.root, 'runner.pid');
    fs.writeFileSync(pidFile, '999999999');
    store.lock();
    assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), String(process.pid));
    const other = spawn('sh', ['-c', 'sleep 30; : src/runner/index.ts']);
    try {
      fs.writeFileSync(pidFile, String(other.pid));
      assert.throws(() => store.lock(), /another runner/);
    } finally {
      other.kill('SIGKILL');
    }
  });
});

describe('request isolation (SEC-4)', () => {
  it('launches from the private validated copy, whatever happens to the request directory later', async () => {
    const h = harness({}, { up: () => new Promise(() => {}) });
    const dir = h.request(id(1));
    fs.writeFileSync(path.join(dir, 'assets', 'a.txt'), 'original');
    h.m.submit(id(1), dir);
    fs.writeFileSync(path.join(dir, 'spec.json'), '{"network":"full"}');
    fs.writeFileSync(path.join(dir, 'compose.run.yml'), 'services: {proxy: {privileged: true}}');
    const priv = path.join(h.stateDir, id(1));
    assert.equal(fs.statSync(h.stateDir).mode & 0o777, 0o700);
    const files = h.argv[0].filter((_, i, a) => a[i - 1] === '-f');
    assert.deepEqual(files, ['docker-compose.yml', path.join(priv, 'compose.run.yml')]);
    const spec = JSON.parse(fs.readFileSync(path.join(priv, 'input', 'spec.json'), 'utf8'));
    assert.deepEqual([spec.name, spec.allowed_origins], ['t', ['http://app.test']]);
    assert.equal(fs.readFileSync(path.join(priv, 'input', 'assets', 'a.txt'), 'utf8'), 'original');
    assert.equal(fs.existsSync(path.join(priv, 'input', 'control')), false);
  });

  it('refuses links and special files anywhere in the request, and leaves no state behind', () => {
    const outside = tmp();
    fs.writeFileSync(path.join(outside, 'victim'), 'keep');
    const plant: Record<string, (dir: string) => void> = {
      asset: (d) => fs.symlinkSync('/run/secrets/PW', path.join(d, 'assets', 'x')),
      assets: (d) => {
        fs.rmSync(path.join(d, 'assets'), { recursive: true });
        fs.symlinkSync(outside, path.join(d, 'assets'));
      },
      control: (d) => {
        fs.rmSync(path.join(d, 'control'), { recursive: true });
        fs.symlinkSync(outside, path.join(d, 'control'));
      },
      spec: (d) => {
        fs.renameSync(path.join(d, 'spec.json'), path.join(outside, 's'));
        fs.symlinkSync(path.join(outside, 's'), path.join(d, 'spec.json'));
      },
      fifo: (d) => execFileSync('mkfifo', [path.join(d, 'assets', 'pipe')]),
      dir: (d) => {
        fs.renameSync(d, path.join(outside, 'req'));
        fs.symlinkSync(path.join(outside, 'req'), d);
      },
    };
    for (const [name, attack] of Object.entries(plant)) {
      const h = harness();
      const dir = h.request(id(1));
      attack(dir);
      assert.throws(() => h.m.submit(id(1), dir), RequestError, name);
      assert.equal(h.m.status(id(1)), null);
      assert.equal(fs.existsSync(path.join(h.stateDir, id(1))), false);
    }
  });

  it('does not write through a link planted at control/cancel, and still stops the run', async () => {
    const h = harness({ cancelGraceMs: 5 });
    const dir = h.request(id(1));
    const victim = path.join(h.data, 'victim');
    fs.writeFileSync(victim, 'keep');
    h.m.submit(id(1), dir);
    await until(() => h.state(id(1)) === 'running', 'running');
    fs.symlinkSync(victim, path.join(dir, 'control', 'cancel'));
    h.m.cancel(id(1));
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
    await until(() => h.count(`down ${id(1)}`) === 1, 'forced down');
    await h.end(id(1), 137);
    await until(() => h.state(id(1)) === 'cancelled', 'cancelled');
  });

  it('mounts only the secret files the run needs', async () => {
    const h = harness({}, { up: () => new Promise(() => {}) });
    for (const n of ['PW', 'OTHER', 'RUNNER_TOKEN']) fs.writeFileSync(path.join(h.secretsDir, n), 'v');
    h.m.submit(id(1), h.request(id(1), { secrets: { PW: { origins: ['http://app.test'], input_types: ['password'] } } }));
    const priv = path.join(h.stateDir, id(1));
    const overlay = JSON.parse(fs.readFileSync(path.join(priv, 'compose.run.yml'), 'utf8'));
    const mounts = overlay.services.orchestrator.volumes.map((v: { source: string; target: string }) => [v.target, v.source]);
    assert.deepEqual(mounts, [
      ['/run-input', path.join(priv, 'input')],
      ['/control', path.join(h.data, 'requests', id(1), 'control')],
      ['/run/secrets', path.join(priv, 'secrets')],
      ['/run/secrets/PW', fs.realpathSync(path.join(h.secretsDir, 'PW'))],
    ]);
    assert.equal(fs.readFileSync(path.join(priv, 'secrets', 'PW'), 'utf8'), ''); // a mount point, not a copy
  });

  it('writes a read-only overlay that survives odd paths', () => {
    const o = JSON.parse(composeOverlay({ inputDir: '/a"b: $HOME', controlDir: '/c', secretsMount: '/s', secretFiles: {} }));
    assert.equal(o.services.orchestrator.volumes[0].source, '/a"b: $$HOME');
    assert.deepEqual(o.services.proxy.volumes[0].target, '/run-input/spec.json');
    for (const v of [...o.services.orchestrator.volumes, ...o.services.proxy.volumes]) assert.equal(v.read_only, true);
  });
});

describe('dockerExec', () => {
  it('keeps stdout and stderr apart and returns the exit code', async () => {
    assert.deepEqual(await dockerExec('/', 'sh')(['-c', 'echo out; echo warn >&2; exit 3'], process.env), ok('out\n', 'warn\n', 3));
  });
  it('runs in its own process group, so Ctrl-C on the runner does not reach it (SRV-12)', async () => {
    const r = await dockerExec('/', 'sh')(['-c', 'echo $$; ps -o pgid= -p $$'], process.env);
    const [pid, pgid] = r.stdout.trim().split(/\s+/);
    assert.equal(pgid, pid);
  });
  it('stops the whole group on abort', async () => {
    const stop = new AbortController();
    const t0 = Date.now();
    setTimeout(() => stop.abort(), 50);
    const r = await dockerExec('/', 'sh')(['-c', 'sleep 30 & wait'], process.env, stop.signal);
    assert.notEqual(r.code, 0);
    assert.ok(Date.now() - t0 < 5000);
  });
});

describe('host scripts', () => {
  it('setup-test-secrets.sh keeps existing credentials unless forced (TST-15)', () => {
    const cwd = tmp();
    const file = path.join(cwd, 'secrets', 'TEST_USER_EMAIL');
    const run = (...args: string[]) => execFileSync('sh', [path.join(REPO, 'scripts/setup-test-secrets.sh'), ...args], { cwd });
    run();
    assert.equal(fs.readFileSync(file, 'utf8'), 'agent@example.test');
    fs.writeFileSync(file, 'real@user');
    run();
    assert.equal(fs.readFileSync(file, 'utf8'), 'real@user');
    run('--force');
    assert.equal(fs.readFileSync(file, 'utf8'), 'agent@example.test');
  });

  /** run-test.sh against a fake docker that logs its arguments; `wait` blocks while $dir/block exists. */
  const fakeRun = (status: string) => {
    const dir = tmp();
    fs.writeFileSync(
      path.join(dir, 'docker'),
      `#!/bin/sh
echo "$*" >> "${dir}/log"
case "$*" in
  *" ps -a -q orchestrator") echo cid ;;
  "wait cid") while [ -e "${dir}/block" ]; do sleep 0.05; done; echo 0 ;;
  "inspect "*) echo "${status}" ;;
  "logs --tail 1 cid") echo 'UNVERIFIED: nothing was checked' ;;
esac
`,
      { mode: 0o755 },
    );
    fs.mkdirSync(path.join(dir, 'tests/specs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests/specs/x.json'), '{}');
    const start = (spec = 'specs/x.json') =>
      spawn('sh', [path.join(REPO, 'scripts/run-test.sh'), spec, 'stub/x'], {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        stdio: ['ignore', fs.openSync(path.join(dir, 'out'), 'w'), 'ignore'],
      });
    const log = () => (fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8') : '');
    return { dir, start, log };
  };
  const exitOf = (p: ReturnType<typeof spawn>) => new Promise<number | null>((r) => p.on('exit', (c) => r(c)));

  it('run-test.sh reports the exit code of an orchestrator that already exited (TST-18)', async () => {
    const f = fakeRun('exited:3');
    assert.equal(await exitOf(f.start()), 3);
    assert.match(f.log(), / down -v/);
    // The reason comes last; no artifact directory was made, so none is named.
    assert.match(fs.readFileSync(path.join(f.dir, 'out'), 'utf8'), /\nUNVERIFIED: nothing was checked\n$/);
  });

  it('run-test.sh refuses a test file that does not exist before it starts anything', async () => {
    const f = fakeRun('exited:0');
    assert.equal(await exitOf(f.start('tests/specs/x.json')), 2);
    assert.equal(f.log(), '');
  });

  it('run-test.sh never reports success for a container that is not finished', async () => {
    assert.equal(await exitOf(fakeRun('running:0').start()), 1);
  });

  it('run-test.sh tears down when it is signalled (TST-8)', async () => {
    for (const [sig, code] of [
      ['SIGTERM', 143],
      ['SIGINT', 130],
    ] as const) {
      const f = fakeRun('running:0');
      fs.writeFileSync(path.join(f.dir, 'block'), '');
      const p = f.start();
      const exit = exitOf(p);
      await until(() => f.log().includes('wait cid'), 'docker wait');
      p.kill(sig);
      assert.equal(await exit, code);
      fs.rmSync(path.join(f.dir, 'block'));
      assert.match(f.log(), / down -v/, sig);
    }
  });
});

describe('addresses and directories', () => {
  it('splits host and port (DRY-17)', () => {
    const d = { host: '127.0.0.1', port: 7071 };
    assert.deepEqual(splitHostPort('', d), d);
    assert.deepEqual(splitHostPort('172.17.0.1:0', d), { host: '172.17.0.1', port: 0 });
    assert.deepEqual(splitHostPort('172.17.0.1', d), { host: '172.17.0.1', port: 7071 });
    assert.deepEqual(splitHostPort('8000', d), { host: '127.0.0.1', port: 8000 });
    assert.deepEqual(splitHostPort('[::1]:8000', d), { host: '::1', port: 8000 });
    for (const bad of ['a:b', '1.2.3.4:99999', '::1']) assert.throws(() => splitHostPort(bad, d), /invalid address/);
  });
  it('opens the request root to the ui container (SRV-13)', () => {
    assert.equal(fs.statSync(prepareRequestRoot(tmp())).mode & 0o1777, 0o1777);
  });
  it('SPEC §2.4 carries gen-squid-conf byte for byte', () => {
    const script = fs.readFileSync(path.join(REPO, 'docker/proxy/gen-squid-conf'), 'utf8');
    assert.ok(fs.readFileSync(path.join(REPO, 'SPEC.md'), 'utf8').includes(`\`\`\`sh\n${script}\`\`\``));
  });
});
