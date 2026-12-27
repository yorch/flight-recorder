import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRunnerHandler } from '../../src/runner/http.ts';
import { RunManager } from '../../src/runner/manager.ts';
import { agentEgressHosts, loadRunRequest, PROVIDERS, providerOf, RequestError, resolveRequestDir } from '../../src/runner/request.ts';
import { loadOrCreateToken, tokenMatches } from '../../src/runner/token.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));
const GOOD_ID = '20261030-123456-ab12';

const must = <T>(v: T | null | undefined): NonNullable<T> => {
  assert.ok(v != null, 'expected non-null value');
  return v;
};

describe('tokenMatches', () => {
  const t = 'a'.repeat(64);
  it('accepts the right token', () => assert.equal(tokenMatches(t, t), true));
  it('rejects a wrong token of equal length', () => assert.equal(tokenMatches('b'.repeat(64), t), false));
  it('rejects different lengths', () => assert.equal(tokenMatches('short', t), false));
});

describe('loadOrCreateToken', () => {
  it('generates a 0600 file, then reloads it', () => {
    const dir = tmp();
    const first = loadOrCreateToken(dir);
    assert.equal(first.generated, true);
    assert.match(first.token, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(path.join(dir, 'RUNNER_TOKEN')).mode & 0o777, 0o600);
    const second = loadOrCreateToken(dir);
    assert.deepEqual(second, { token: first.token, generated: false });
  });
});

describe('resolveRequestDir', () => {
  const data = '/tmp/data';
  it('accepts a well-formed run_id', () => assert.equal(resolveRequestDir(data, GOOD_ID), path.join(data, 'requests', GOOD_ID)));
  it('rejects malformed ids and traversal', () => {
    for (const bad of ['x', '../etc', '20261030-123456', '2026103-123456-ab12', '20261030-123456-AB12', '..%2f..', GOOD_ID.toUpperCase()]) {
      assert.equal(resolveRequestDir(data, bad), null, bad);
    }
  });
});

const mkReqDir = (id: string, files: Record<string, string>): string => {
  const data = tmp();
  const dir = path.join(data, 'requests', id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
};
const REQ = (id = GOOD_ID, model = 'stub//run-input/stub/script.json') => JSON.stringify({ run_id: id, model });
const SECRETS = tmp();
const SPEC = JSON.stringify({ name: 't', start_url: 'http://app.test', goal: 'g' });

describe('loadRunRequest', () => {
  it('loads a valid request', () => {
    const dir = mkReqDir(GOOD_ID, { 'request.json': REQ(), 'spec.json': SPEC });
    const { spec, ...rest } = loadRunRequest(dir, GOOD_ID, SECRETS);
    assert.deepEqual(rest, { runId: GOOD_ID, model: 'stub//run-input/stub/script.json', provider: 'stub', secrets: [] });
    assert.deepEqual(spec.allowed_origins, ['http://app.test']);
  });
  it('rejects a missing request.json', () => {
    const dir = mkReqDir(GOOD_ID, { 'spec.json': SPEC });
    assert.throws(() => loadRunRequest(dir, GOOD_ID, SECRETS), RequestError);
  });
  it('rejects an invalid spec', () => {
    const dir = mkReqDir(GOOD_ID, { 'request.json': REQ(), 'spec.json': '{"name":1}' });
    assert.throws(() => loadRunRequest(dir, GOOD_ID, SECRETS), /invalid spec\.json/);
  });
  it('rejects an unknown provider', () => {
    const dir = mkReqDir(GOOD_ID, { 'request.json': REQ(GOOD_ID, 'ollama/llama'), 'spec.json': SPEC });
    assert.throws(() => loadRunRequest(dir, GOOD_ID, SECRETS), /unknown model provider/);
  });
  it('explains an invalid spec in words, not zod JSON', () => {
    const dir = mkReqDir(GOOD_ID, { 'request.json': REQ(), 'spec.json': SPEC.replace('}', ',"allowed_hosts":["bad host!"]}') });
    assert.throws(() => loadRunRequest(dir, GOOD_ID, SECRETS), /^Error: invalid spec\.json: allowed_hosts\[0\]: [^{]*$/);
  });
  const withSecret = (name: string) =>
    JSON.stringify({ ...JSON.parse(SPEC), secrets: { [name]: { origins: ['http://app.test'], input_types: ['text'] } } });
  it('refuses platform keys and unsafe names as run credentials', () => {
    const secrets = tmp();
    for (const name of ['ANTHROPIC_API_KEY', 'RUNNER_TOKEN', 'UI_TOKEN', 'openai_api_key']) {
      fs.writeFileSync(path.join(secrets, name), 'x');
      const dir = mkReqDir(GOOD_ID, { 'request.json': REQ(), 'spec.json': withSecret(name) });
      assert.throws(() => loadRunRequest(dir, GOOD_ID, secrets), RequestError, name);
    }
    const dir = mkReqDir(GOOD_ID, { 'request.json': REQ(), 'spec.json': withSecret('../x') });
    assert.throws(() => loadRunRequest(dir, GOOD_ID, secrets), RequestError);
  });
  it('lists the secret files the run needs and refuses when one is missing', () => {
    const secrets = tmp();
    const dir = mkReqDir(GOOD_ID, { 'request.json': REQ(GOOD_ID, 'anthropic/claude'), 'spec.json': withSecret('USER_PW') });
    assert.throws(() => loadRunRequest(dir, GOOD_ID, secrets), /needs USER_PW/);
    fs.writeFileSync(path.join(secrets, 'USER_PW'), 'x');
    assert.throws(() => loadRunRequest(dir, GOOD_ID, secrets), /needs ANTHROPIC_API_KEY/);
    fs.writeFileSync(path.join(secrets, 'ANTHROPIC_API_KEY'), 'x');
    assert.deepEqual(loadRunRequest(dir, GOOD_ID, secrets).secrets, ['USER_PW', 'ANTHROPIC_API_KEY']);
  });
  it('rejects a run_id mismatch', () => {
    const dir = mkReqDir(GOOD_ID, { 'request.json': REQ('20261030-123456-cdef'), 'spec.json': SPEC });
    assert.throws(() => loadRunRequest(dir, GOOD_ID, SECRETS), /does not match/);
  });
});

describe('provider/egress mapping', () => {
  it('maps providers', () => {
    assert.equal(providerOf('anthropic/claude'), 'anthropic');
    assert.equal(providerOf('stub//tests/x.json'), 'stub');
    assert.equal(providerOf('bogus'), null);
    assert.equal(providerOf('evil/x'), null);
    assert.equal(providerOf('anthropic/'), null);
    assert.equal(agentEgressHosts('anthropic'), 'api.anthropic.com');
    assert.equal(agentEgressHosts('stub'), 'stub.invalid');
  });
  it('runs share fixed image names, so that a run leaves no tags of its own behind', () => {
    const yml = fs.readFileSync(path.join(import.meta.dirname, '../../docker-compose.yml'), 'utf8');
    assert.deepEqual(
      [...yml.matchAll(/^ {2}(\w+):\n {4}image: (\S+).*\n {4}build: /gm)].map((m) => [m[1], m[2]]),
      ['proxy', 'browser', 'orchestrator'].map((s) => [s, `flight-recorder-${s}`]),
    );
  });
  it('is the same in scripts/run-test.sh', () => {
    const sh = fs.readFileSync(path.join(import.meta.dirname, '../../scripts/run-test.sh'), 'utf8');
    const mapped = Object.fromEntries([...sh.matchAll(/^\s*(\w+)\) default_hosts=(\S+) ;;$/gm)].map((m) => [m[1], m[2]]));
    assert.deepEqual(mapped, Object.fromEntries(PROVIDERS.map((p) => [p, agentEgressHosts(p)])));
  });
});

describe('runner http handler', () => {
  const dataDir = tmp();
  const stateDir = tmp();
  const token = 'f'.repeat(64);
  const calls: string[][] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  type Out = { code: number; stdout: string; stderr: string };
  let releaseWait: ((v: Out) => void) | null = null;
  const exec = async (args: string[], env: NodeJS.ProcessEnv) => {
    calls.push(args);
    envs.push(env);
    if (args[0] === 'wait') return new Promise<Out>((r) => (releaseWait = r));
    if (args.includes('ps')) return { code: 0, stdout: 'cid123\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const manager = new RunManager({
    root: tmp(),
    stateDir,
    secretsDir: SECRETS,
    maxConcurrent: 1,
    extraComposeFiles: [],
    env: { PATH: '/usr/bin' },
    exec,
    cancelGraceMs: 40,
  });
  const server = http.createServer((req, res) => {
    createRunnerHandler({ token, dataDir, manager })(req, res).catch((e) => res.end(String(e)));
  });
  let base = '';
  const req = async (method: string, p: string, opts: { token?: string | null; body?: unknown } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? token}`;
    const r = await fetch(`${base}${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    return { code: r.status, body: (await r.json().catch(() => null)) as Record<string, unknown> | null };
  };

  it('starts on an ephemeral port', async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('401 without/with a wrong token', async () => {
    assert.equal((await req('GET', '/health', { token: null })).code, 401);
    assert.equal((await req('GET', '/health', { token: 'x'.repeat(64) })).code, 401);
    assert.equal((await req('GET', '/health')).code, 200);
  });

  it('400 on malformed run_id / traversal / missing dir', async () => {
    for (const id of ['bad', '../escape', '20261030-123456']) {
      assert.equal((await req('POST', '/runs', { body: { run_id: id } })).code, 400, id);
    }
    assert.equal((await req('GET', `/runs/${encodeURIComponent('..%2f..')}`)).code, 400);
    assert.equal((await req('POST', '/runs', { body: { run_id: GOOD_ID } })).code, 400); // no request dir
    assert.equal((await req('GET', '/runs/20261030-123456-ffff')).code, 404);
    assert.deepEqual((await req('GET', '/runs')).body, { runs: [] });
    assert.equal((await req('POST', '/runs', { body: { run_id: 'x'.repeat(1024 * 1024) } })).code, 413);
  });

  it('enqueues, reports state, cancels a running run', async () => {
    const dir = path.join(dataDir, 'requests', GOOD_ID);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'request.json'), REQ());
    fs.writeFileSync(path.join(dir, 'spec.json'), SPEC);
    const r = await req('POST', '/runs', { body: { run_id: GOOD_ID } });
    assert.equal(r.code, 202);
    for (let i = 0; i < 100 && (await req('GET', `/runs/${GOOD_ID}`)).body?.state !== 'running'; i++) {
      await new Promise((r2) => setTimeout(r2, 20));
    }
    const st = await req('GET', `/runs/${GOOD_ID}`);
    assert.equal(st.body?.state, 'running');
    // execFile env carries the fixed §16.1 launch variables
    const upEnv = envs[calls.findIndex((c) => c.includes('up'))];
    assert.equal(upEnv.RUN_ID, GOOD_ID);
    assert.equal(upEnv.TEST_FILE, '/run-input/spec.json');
    assert.equal(upEnv.AGENT_MODEL, 'stub//run-input/stub/script.json');
    assert.equal(upEnv.AGENT_EGRESS_HOSTS, 'stub.invalid');
    assert.ok(fs.existsSync(path.join(stateDir, GOOD_ID, 'compose.run.yml')));
    assert.ok(fs.existsSync(path.join(dir, 'control')));

    const c = await req('POST', `/runs/${GOOD_ID}/cancel`);
    assert.equal(c.code, 200);
    assert.ok(fs.existsSync(path.join(dir, 'control', 'cancel')));
    must(releaseWait)({ code: 0, stdout: '4\n', stderr: '' });
    for (let i = 0; i < 100; i++) {
      const s = (await req('GET', `/runs/${GOOD_ID}`)).body;
      if (s?.state === 'cancelled') {
        assert.equal(s.exit_code, 4);
        const list = (await req('GET', '/runs')).body as { runs: { run_id: string; state: string }[] };
        assert.deepEqual(
          list.runs.map((x) => [x.run_id, x.state]),
          [[GOOD_ID, 'cancelled']],
        );
        return;
      }
      await new Promise((r2) => setTimeout(r2, 20));
    }
    assert.fail('run never reached cancelled');
  });
});
