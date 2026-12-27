import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApiHandler } from '../../src/server/api.ts';
import { buildSpec, FormError, formFromBody } from '../../src/server/form.ts';
import { ARTIFACT_CSP, artifactCsp, MEDIA_CSP, REPORT_CSP } from '../../src/server/guards.ts';
import { parseMultipart } from '../../src/server/multipart.ts';
import { mergeRunState } from '../../src/server/run-store.ts';
import { httpRunnerClient, type RunnerClient, RunnerError, type RunnerRun } from '../../src/server/runner-client.ts';

const PLAN = { title: 'p', steps: [{ id: 'p1', intent: 'i', expected: 'e' }], criteria: [{ id: 'c1', description: 'd' }] };
const OLD = '20260101-000000-aaaa';
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const listen = async (handler: http.RequestListener): Promise<number> => {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as { port: number }).port;
};

/** The real handler over HTTP, with a scripted runner. */
async function harness(overrides: Partial<RunnerClient> = {}, watchMs?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-runs-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const base: RunnerClient = {
    create: async () => ({ state: 'queued' }),
    cancel: async () => ({ state: 'cancelled' }),
    status: async () => null,
    list: async () => [],
    ...overrides,
  };
  const log = <T>(name: string, result: T): T => {
    calls.push(name);
    return result;
  };
  const runner: RunnerClient = {
    create: (id) => log('create', base.create(id)),
    cancel: (id) => log('cancel', base.cancel(id)),
    status: (id) => log('status', base.status(id)),
    list: () => log('list', base.list()),
  };
  let port = 0;
  const handler = createApiHandler({
    dataDir: path.join(root, 'data'),
    artifactsDir: path.join(root, 'artifacts'),
    secretsDir: path.join(root, 'secrets'),
    uiDist: path.join(root, 'dist'),
    allowedHosts: () => [`127.0.0.1:${port}`],
    runner,
    watchMs,
    sse: { pollMs: 20, heartbeatMs: 50, runnerMs: 30 },
  });
  port = await listen((req, res) => void handler(req, res));
  const call = (method: string, p: string, body?: unknown, headers: http.OutgoingHttpHeaders = {}) =>
    new Promise<{ code: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const post = method === 'POST' ? { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' } : {};
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...post, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ code: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      });
      r.on('error', reject);
      r.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const requests = path.join(root, 'data', 'requests');
  const seed = (id: string, artifacts: Record<string, string> = {}, submitted_at = '2026-01-01T00:00:00Z') => {
    fs.mkdirSync(path.join(requests, id), { recursive: true });
    fs.writeFileSync(
      path.join(requests, id, 'request.json'),
      JSON.stringify({ run_id: id, model: 'stub/x', submitted_at, form: { title: id } }),
    );
    fs.writeFileSync(path.join(requests, id, 'spec.json'), '{}');
    const art = path.join(root, 'artifacts', id);
    fs.mkdirSync(art, { recursive: true });
    for (const [f, text] of Object.entries(artifacts)) fs.writeFileSync(path.join(art, f), text);
    return art;
  };
  const rows = async () => (JSON.parse((await call('GET', '/api/runs')).body) as { runs: Record<string, unknown>[] }).runs;
  const detail = async (id: string) => JSON.parse((await call('GET', `/api/runs/${id}`)).body);
  return { root, port, calls, call, requests, seed, rows, detail };
}

const unreachable = async (): Promise<never> => {
  throw new RunnerError('the runner is not reachable', null, false);
};
const FORM = { title: 't', instructions: 'i', start_url: 'http://app.test', model: 'stub' };

describe('mergeRunState (§16.2)', () => {
  const m = (i: Partial<Parameters<typeof mergeRunState>[0]>) => mergeRunState({ runner: null, ageMs: 0, ...i });
  it('run.json decides over everything', () => {
    const s = m({ run: { status: 'PASSED' }, phase: 'running', runner: { state: 'cancelled' } });
    assert.deepEqual(s, { status: 'PASSED', terminal: true, ended: null });
  });
  it('a runner that says the run ended outranks a stale phase', () => {
    const exited = m({ phase: 'running', runner: { state: 'exited', exit_code: 137, error: 'compose failed' } });
    assert.deepEqual(exited, { status: 'ERROR', terminal: true, ended: { error: 'compose failed', exit_code: 137 } });
    assert.equal(m({ phase: 'postprocessing', runner: { state: 'cancelled' } }).status, 'CANCELLED');
  });
  it('while the runner has it live: the phase, else the runner state', () => {
    assert.deepEqual(m({ phase: 'planning', runner: { state: 'running' } }), { status: 'planning', terminal: false, ended: null });
    assert.equal(m({ runner: { state: 'queued' } }).status, 'queued');
  });
  it('unknown to a reachable runner: ended only after 60 s', () => {
    assert.deepEqual(m({ ageMs: 59_000 }), { status: 'submitted', terminal: false, ended: null });
    assert.equal(m({ ageMs: 61_000, phase: 'running' }).status, 'ERROR');
  });
  it('an unreachable runner alone never ends a run', () => {
    assert.deepEqual(m({ runner: 'unreachable', ageMs: 1e9, phase: 'running' }), { status: 'running', terminal: false, ended: null });
  });
});

describe('run list and detail', () => {
  it('asks the runner once per list, and not at all when every run has finished', async () => {
    const A = '20260101-000001-aaaa';
    const B = '20260101-000002-aaaa';
    const live: RunnerRun[] = [
      { run_id: A, state: 'running' },
      { run_id: B, state: 'exited', exit_code: 1, started_at: 's', ended_at: 'e' },
    ];
    const h = await harness({
      list: async () => live,
      status: async (id) => ({ ...live.find((r) => r.run_id === id), state: 'exited', error: 'boom' }),
    });
    h.seed(OLD, { 'run.json': '{"status":"PASSED","exit_code":0}' });
    await h.rows();
    assert.deepEqual(h.calls, []);
    h.seed(A, { 'status.json': '{"phase":"evaluating"}' });
    h.seed(B, { 'status.json': '{"phase":"running"}' });
    const rows = await h.rows();
    assert.deepEqual(h.calls, ['list', 'status']); // once, for the reason of the run that just ended
    await h.rows();
    assert.deepEqual(h.calls, ['list', 'status', 'list']);
    assert.equal(rows[0].summary, 'boom');
    assert.deepEqual(
      rows.map((r) => [r.run_id, r.status, r.terminal, r.exit_code, r.ended_at]),
      [
        [B, 'ERROR', true, 1, 'e'],
        [A, 'evaluating', false, null, null],
        [OLD, 'PASSED', true, 0, null],
      ],
    );
  });
  it('keeps working without the runner and picks up a rewritten run.json', async () => {
    const h = await harness({ list: unreachable, status: unreachable });
    const art = h.seed(OLD, { 'status.json': '{"phase":"running"}', 'run.json': '{"status":"PAS' });
    assert.deepEqual([(await h.rows())[0].status, (await h.rows())[0].terminal], ['running', false]);
    fs.writeFileSync(path.join(art, 'run.json'), '{"status":"FAILED"}');
    assert.equal((await h.rows())[0].status, 'FAILED');
    fs.writeFileSync(path.join(art, 'run.json'), '{"status":"PASSED"}');
    fs.utimesSync(path.join(art, 'run.json'), 1, 1);
    assert.equal((await h.rows())[0].status, 'PASSED');
    fs.rmSync(path.join(h.requests, OLD), { recursive: true });
    assert.deepEqual(await h.rows(), []);
  });
  it('detail carries the merged status, the runner failure and the raw status.json', async () => {
    const run: RunnerRun = { state: 'exited', exit_code: 17, error: 'no docker', log_tail: 'tail', ended_at: '2026-01-01T00:00:30.000Z' };
    const h = await harness({ status: async () => run });
    const t = Date.parse('2026-01-01T00:00:00Z');
    h.seed(OLD, {
      'status.json': '{"phase":"running"}',
      'events.jsonl': `{"seq":0,"type":"RUN_START","t_ms":${t}}\n{"seq":1,"type":"RU`,
    });
    const d = await h.detail(OLD);
    assert.deepEqual(
      [d.display_status, d.terminal, d.runner_state, d.runner_error, d.runner_exit_code, d.runner_log_tail],
      ['ERROR', true, 'exited', 'no docker', 17, 'tail'],
    );
    assert.deepEqual(d.status, { phase: 'running' });
    assert.equal(d.run, null);
    assert.equal(d.progress.counters.elapsed_s, 30); // the clock stopped when the runner saw it end
    assert.equal(d.events.count, 1); // the half-written last line does not blank the summary
    assert.equal(d.events.tail[0].type, 'RUN_START');
  });
  it('a run seen to end stays ended, with its reason, once the runner is down or has forgotten it', async () => {
    let list: RunnerClient['list'] = unreachable;
    let answer: () => Promise<RunnerRun | null> = async () => ({
      state: 'exited',
      exit_code: 137,
      error: 'killed',
      log_tail: 'tail',
      ended_at: 'e',
    });
    const h = await harness({ status: () => answer(), list: () => list() });
    h.seed(OLD, { 'status.json': '{"phase":"running"}' });
    assert.equal((await h.detail(OLD)).runner_reachable, true);
    for (const next of [unreachable, async () => null]) {
      answer = next;
      const d = await h.detail(OLD);
      assert.deepEqual(
        [d.display_status, d.terminal, d.runner_error, d.runner_exit_code, d.runner_log_tail],
        ['ERROR', true, 'killed', 137, 'tail'],
      );
      assert.equal(d.runner_reachable, next !== unreachable);
      const [r] = await h.rows();
      assert.deepEqual([r.status, r.summary, r.exit_code, r.ended_at], ['ERROR', 'killed', 137, 'e']);
    }
    answer = async () => ({ state: 'running' }); // a live answer still wins
    assert.equal((await h.detail(OLD)).terminal, false);
    list = async () => [{ run_id: OLD, state: 'running' }];
    assert.deepEqual([(await h.rows())[0].status, (await h.rows())[0].summary], ['running', null]);
  });
  it('notices an end that nobody was watching', async () => {
    const h = await harness(
      { list: async () => [{ run_id: OLD, state: 'exited' }], status: async () => ({ state: 'exited', error: 'killed' }) },
      10,
    );
    h.seed(OLD);
    const file = path.join(h.requests, OLD, 'ended.json');
    for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).error, 'killed');
  });
  it('the list says whether the runner answered, when it had to be asked', async () => {
    const h = await harness({ list: unreachable });
    const reachable = async () => JSON.parse((await h.call('GET', '/api/runs')).body).runner_reachable;
    assert.equal(await reachable(), null);
    h.seed(OLD);
    assert.equal(await reachable(), false);
  });
  it('explains a run the runner has no record of', async () => {
    const h = await harness();
    h.seed(OLD);
    const d = await h.detail(OLD);
    assert.equal(d.display_status, 'ERROR');
    assert.match(d.runner_error, /no record of this run/);
  });
});

describe('SSE', () => {
  const stream = (port: number, id: string, onText: (all: string, req: http.ClientRequest) => void = () => {}) =>
    new Promise<string>((resolve) => {
      let all = '';
      const req = http.get({ host: '127.0.0.1', port, path: `/api/runs/${id}/events` }, (res) => {
        res.on('data', (c) => {
          all += c;
          onText(all, req);
        });
        res.on('close', () => resolve(all));
      });
      req.on('error', () => resolve(all));
    });
  const doneOf = (text: string) => JSON.parse(/event: done\ndata: (.*)\n\n$/.exec(text)?.[1] ?? 'null');

  it('ends a run that left no run.json with a synthetic done', async () => {
    const h = await harness({ status: async () => ({ state: 'cancelled', exit_code: null }) });
    h.seed(OLD, { 'status.json': '{"phase":"postprocessing"}' });
    const done = doneOf(await stream(h.port, OLD));
    assert.deepEqual([done.status, done.exit_code, done.synthetic], ['CANCELLED', null, true]);
    assert.match(done.error, /cancelled/);
  });
  it('waits out a half-written run.json, then sends it on one line', async () => {
    const h = await harness({ status: async () => ({ state: 'running' }) });
    const art = h.seed(OLD, { 'run.json': '{\n  "status": "PAS' });
    let completed = false;
    const text = await stream(h.port, OLD, (all) => {
      if (completed || !all.includes(': ping')) return; // heartbeats flow while nothing happens
      assert.doesNotMatch(all, /event: done/);
      completed = true;
      fs.writeFileSync(path.join(art, 'run.json'), '{\n  "status": "PASSED"\n}\n');
    });
    assert.ok(completed);
    assert.deepEqual(doneOf(text), { status: 'PASSED' });
  });
});

describe('submitting a run', () => {
  const dirs = (h: { requests: string }) => (fs.existsSync(h.requests) ? fs.readdirSync(h.requests) : []);
  const noAnswer = async (): Promise<never> => {
    throw new RunnerError('the runner did not answer within 5 s', null);
  };

  it('removes the request dir when the runner refuses or cannot be reached', async () => {
    const refuse = async (): Promise<never> => {
      throw new RunnerError('invalid spec.json: nope', 400);
    };
    for (const create of [refuse, unreachable]) {
      const h = await harness({ create });
      const r = await h.call('POST', '/api/runs', FORM);
      assert.equal(r.code, 502);
      assert.match(JSON.parse(r.body).error, /runner refused the run: (invalid|the runner)/);
      assert.deepEqual(dirs(h), []);
    }
  });
  it('asks what happened after a timeout: accepted, unknown, or still unclear', async () => {
    const accepted = await harness({ create: noAnswer, status: async () => ({ state: 'starting' }) });
    assert.equal((await accepted.call('POST', '/api/runs', FORM)).code, 201);
    assert.equal(dirs(accepted).length, 1);
    const unknown = await harness({ create: noAnswer });
    assert.equal((await unknown.call('POST', '/api/runs', FORM)).code, 502);
    assert.deepEqual(dirs(unknown), []);
    const unclear = await harness({ create: noAnswer, status: noAnswer });
    assert.equal((await unclear.call('POST', '/api/runs', FORM)).code, 504);
    assert.equal(dirs(unclear).length, 1);
  });
  it('a refused rerun leaves nothing either, and a good one gets its own id and time', async () => {
    const h = await harness({ create: unreachable });
    h.seed(OLD);
    assert.equal((await h.call('POST', `/api/runs/${OLD}/rerun`, {})).code, 502);
    assert.deepEqual(dirs(h), [OLD]);
    const ok = await harness();
    ok.seed(OLD);
    const { run_id } = JSON.parse((await ok.call('POST', `/api/runs/${OLD}/rerun`, {})).body);
    const req = JSON.parse(fs.readFileSync(path.join(ok.requests, run_id, 'request.json'), 'utf8'));
    assert.equal(req.run_id, run_id);
    assert.notEqual(req.submitted_at, '2026-01-01T00:00:00Z');
    assert.equal(req.form.title, OLD);
  });
  it('approve and reject need a run that is waiting for approval', async () => {
    const h = await harness({ status: async () => ({ state: 'running' }) });
    const art = h.seed(OLD, { 'status.json': '{"phase":"running"}' });
    const early = await h.call('POST', `/api/runs/${OLD}/approve`, {});
    assert.equal(early.code, 409);
    assert.match(early.body, /not waiting for approval/);
    fs.writeFileSync(path.join(art, 'status.json'), '{"phase":"awaiting_approval"}');
    const bad = await h.call('POST', `/api/runs/${OLD}/approve`, { plan: { ...PLAN, steps: [] } });
    assert.equal(bad.code, 400);
    assert.match(JSON.parse(bad.body).error, /^invalid plan: steps: /);
    assert.equal((await h.call('POST', `/api/runs/${OLD}/reject`, {})).code, 200);
  });
  it('cancelling a run the runner lost is a 409, not a gateway error', async () => {
    const h = await harness({
      cancel: async () => {
        throw new RunnerError('unknown run', 404);
      },
    });
    h.seed(OLD);
    assert.equal((await h.call('POST', `/api/runs/${OLD}/cancel`, {})).code, 409);
  });
});

describe('form parsing', () => {
  const fields = { instructions: '12345', start_url: 'http://app.test/x', model: 'stub' };
  it('keeps free text as typed', () => {
    for (const text of ['404', 'null', 'true', '"quoted"', '{"a":1}']) {
      const f = formFromBody({ ...fields, title: text, instructions: text });
      assert.deepEqual([f.title, f.instructions], [text, text]);
      assert.equal(buildSpec(f).goal, text);
    }
  });
  it('decodes structured multipart fields', () => {
    const f = formFromBody(
      {
        ...fields,
        credentials: '[{"name":"A","input_types":["text"]}]',
        max_steps: '7',
        budgets: '{"timeout_s":9}',
        review_plan: 'true',
        allowed_hosts: 'a.test, b.test:443',
        allowed_origins: '["https://sso.test"]',
        title: '',
        network: '',
      },
      ['x.png'],
    );
    assert.deepEqual(f.credentials, [{ name: 'A', input_types: ['text'] }]);
    assert.deepEqual([f.budgets?.max_steps, f.budgets?.timeout_s], [7, 9]);
    assert.equal(f.review_plan, true);
    assert.deepEqual(f.allowed_hosts, ['a.test', 'b.test:443']);
    assert.deepEqual(f.allowed_origins, ['https://sso.test']);
    assert.deepEqual(f.assets, ['x.png']);
    assert.equal(f.title, undefined);
  });
  it('reports malformed fields as sentences', () => {
    const fail = (extra: Record<string, unknown>, re: RegExp) =>
      assert.throws(
        () => buildSpec(formFromBody({ ...fields, ...extra })),
        (e: Error) => e instanceof FormError && re.test(e.message) && !e.message.includes('{'),
      );
    fail({ credentials: '{"name":"A"}' }, /^credentials: expected array/);
    fail({ max_steps: 'many' }, /^budgets\.max_steps: expected number/);
    fail({ budgets: '{"max_step":3}' }, /^budgets: .*max_step/);
    fail({ title: 404 }, /^title: expected string/);
    fail({ allowed_hosts: ['ok.test', 'bad host!'] }, /allowed_hosts\[1\]: invalid allowed_hosts entry .*\('bad host!'\)/);
    fail({ allowed_hosts: ['ok.test:99999'] }, /allowed_hosts\[0\]: invalid allowed_hosts entry/);
    fail({ allowed_hosts: ['ok.test:0'] }, /allowed_hosts\[0\]: invalid allowed_hosts entry/);
    fail({ allowed_origins: ['https://ok.test:0'] }, /allowed_origins\[1\]: invalid allowed_origins entry/);
    fail({ reveiw_plan: true }, /^unknown field 'reveiw_plan' \(known: .*review_plan/);
    fail({ credentials: [{ name: 'A', input_types: ['text'], origin: 'x' }] }, /^credentials\[0\]: .*origin/i);
    fail({ start_url: 'http://me:hunter2@app.test/' }, /^start_url must not contain a user name or password/);
    fail({ assets: ['hero.png'] }, /^no file was uploaded for asset 'hero\.png'/);
    fail({ budgets: 7 }, /^budgets: expected object/);
  });
  it('extra origins add to the start origin', () => {
    const origins = (o: string[]) => buildSpec({ ...FORM, allowed_origins: o }).allowed_origins;
    assert.deepEqual(origins(['https://sso.test']), ['http://app.test', 'https://sso.test']);
    assert.deepEqual(origins(['http://app.test/']), ['http://app.test']);
  });
  it('refuses platform keys as credentials', () => {
    for (const name of ['ANTHROPIC_API_KEY', 'RUNNER_TOKEN', 'UI_TOKEN'])
      assert.throws(() => buildSpec({ ...FORM, credentials: [{ name, input_types: ['text'] }] }), /platform key/);
  });
  it('refuses two uploads that sanitise to one name', () => {
    const part = (n: string) => `--X\r\ncontent-disposition: form-data; name="assets"; filename="${n}"\r\n\r\nx\r\n`;
    const body = Buffer.from(`${part('a b.png')}${part('A_b.png')}--X--\r\n`);
    const limits = { maxFiles: 5, maxFileBytes: 10 };
    assert.throws(() => parseMultipart(body, 'multipart/form-data; boundary=X', limits), /both named 'A_b.png'/);
  });
  it('a body that is not an object, or a bad URL, is a 400', async () => {
    const h = await harness();
    assert.equal((await h.call('POST', '/api/runs', [1])).code, 400);
    assert.equal((await h.call('GET', '//')).code, 400);
  });
});

describe('static files', () => {
  it('serves ranges, empty files and 416s', async () => {
    const h = await harness();
    h.seed(OLD, { 'final.mp4': '0123456789', 'raw.mkv': '' });
    const get = (f: string, range?: string) => h.call('GET', `/artifacts/${OLD}/${f}`, undefined, range ? { range } : {});
    const cases: [string, number, string, string | undefined][] = [
      ['bytes=2-4', 206, '234', 'bytes 2-4/10'],
      ['bytes=-3', 206, '789', 'bytes 7-9/10'],
      ['bytes=8-99', 206, '89', 'bytes 8-9/10'],
      ['bytes=10-', 416, '', 'bytes */10'],
      ['bytes=1-2,4-5', 200, '0123456789', undefined],
    ];
    for (const [range, code, body, contentRange] of cases) {
      const r = await get('final.mp4', range);
      assert.deepEqual([r.code, r.body, r.headers['content-range']], [code, body, contentRange]);
    }
    const empty = await get('raw.mkv');
    assert.deepEqual([empty.code, empty.body, empty.headers['content-length']], [200, '', '0']);
  });
  it('closes the file when the client aborts a download', async () => {
    if (process.platform !== 'linux') return; // counts this process's descriptors through /proc
    const h = await harness();
    const art = h.seed(OLD);
    const file = path.join(art, 'final.mp4');
    fs.writeFileSync(file, Buffer.alloc(30 * 1024 * 1024));
    const open = () =>
      fs.readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`) === fs.realpathSync(file);
        } catch {
          return false;
        }
      }).length;
    for (let i = 0; i < 5; i++)
      await new Promise<void>((resolve) => {
        const r = http.get(
          { host: '127.0.0.1', port: h.port, path: `/artifacts/${OLD}/final.mp4`, headers: { range: 'bytes=0-' } },
          (res) => {
            res.once('data', () => {
              r.destroy();
              resolve();
            });
            res.on('error', () => {});
          },
        );
        r.on('error', () => {});
      });
    for (let i = 0; i < 100 && open() > 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(open(), 0);
  });
  it('the console cannot be framed; only the top-level report keeps its origin, still without scripts', async () => {
    const h = await harness();
    fs.mkdirSync(path.join(h.root, 'dist'));
    fs.writeFileSync(path.join(h.root, 'dist', 'index.html'), '<p>spa');
    for (const p of ['/', '/runs/x']) {
      const r = await h.call('GET', p);
      assert.equal(r.body, '<p>spa');
      assert.match(String(r.headers['content-security-policy']), /frame-ancestors 'none'/);
      assert.equal(r.headers['x-frame-options'], 'DENY');
    }
    h.seed(OLD, { 'report.html': 'r', 'other.html': 'o' });
    assert.equal((await h.call('GET', `/artifacts/${OLD}/report.html`)).headers['content-security-policy'], REPORT_CSP);
    assert.equal((await h.call('GET', `/artifacts/${OLD}/other.html`)).headers['content-security-policy'], ARTIFACT_CSP);
    assert.equal(artifactCsp(`${OLD}/logs/report.html`), ARTIFACT_CSP);
    for (const f of ['final.mp4', 'raw.mkv']) assert.equal(artifactCsp(`${OLD}/${f}`), MEDIA_CSP);
    assert.doesNotMatch(MEDIA_CSP, /sandbox|script-src/); // a sandboxed document cannot load its own video
    assert.match(REPORT_CSP, /^sandbox allow-same-origin; default-src 'none'/);
    assert.doesNotMatch(REPORT_CSP, /allow-scripts|script-src/);
  });
});

describe('httpRunnerClient', () => {
  it('reads the token on every call and separates refusals, unknown runs and silence', async () => {
    let token = '';
    const port = await listen((req, res) => {
      const reply = (code: number, body: unknown) => res.writeHead(code).end(JSON.stringify(body));
      if (req.url === '/runs/slow') return;
      if (req.headers.authorization !== 'Bearer good') return reply(401, { error: 'unauthorized' });
      if (req.method === 'POST') return reply(202, { state: 'queued' });
      if (req.url === '/runs') return reply(200, { runs: [{ run_id: OLD, state: 'running' }] });
      return reply(404, { error: 'unknown run' });
    });
    const c = httpRunnerClient(`http://127.0.0.1:${port}`, () => token, 100);
    await assert.rejects(c.create(OLD), (e: RunnerError) => e.httpStatus === 401 && e.message === 'unauthorized');
    token = 'good'; // the runner generated it after the console started
    assert.deepEqual(await c.create(OLD), { state: 'queued' });
    assert.deepEqual(await c.cancel(OLD), { state: 'queued' });
    assert.equal(await c.status(OLD), null);
    assert.equal((await c.list())[0].run_id, OLD);
    await assert.rejects(c.status('slow'), (e: RunnerError) => e.httpStatus === null && e.delivered && /did not answer/.test(e.message));
    const dead = httpRunnerClient('http://127.0.0.1:1', () => token);
    await assert.rejects(dead.create(OLD), (e: RunnerError) => !e.delivered && /not reachable/.test(e.message));
  });
});
