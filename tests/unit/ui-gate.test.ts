import { afterAll, beforeAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const GATE = path.resolve(import.meta.dirname, '../../scripts/ui-gate.ts');
const TEAM = 'example.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const mint = (key = privateKey, claims: Record<string, unknown> = {}) => {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const body = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ iss: `https://${TEAM}`, aud: [AUD], exp, ...claims })}`;
  return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
};
const basic = (user: string, pass: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });

/** The real gate process in front of a dummy console. */
describe('ui-gate', () => {
  const secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-gate-'));
  const seen: { url?: string; method?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  let gate: ChildProcess;
  let gatePort = 0;
  let password = '';
  let out = '';
  const upstream = http.createServer((req, res) => {
    if (req.url === '/dies') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n');
      setTimeout(() => res.destroy(), 50);
      return;
    }
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body });
      res.writeHead(201, { 'x-upstream': 'yes' }).end('console');
    });
  });
  const jwks = http.createServer((_req, res) => res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] })));
  const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));

  beforeAll(async () => {
    const [up, keys] = [await listen(upstream), await listen(jwks)];
    gate = spawn(process.execPath, [GATE], {
      env: {
        PATH: process.env.PATH,
        GATE_BIND: '127.0.0.1:0',
        GATE_UPSTREAM: `127.0.0.1:${up}`,
        SECRETS_DIR: secrets,
        GATE_ACCESS_TEAM_DOMAIN: `https://${TEAM}/`, // as copied from the dashboard
        GATE_ACCESS_AUD: AUD,
        GATE_ACCESS_JWKS_URL: `http://127.0.0.1:${keys}/`,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    gatePort = await new Promise<number>((resolve, reject) => {
      gate.on('exit', (code) => reject(new Error(`gate exited ${code}: ${out}`)));
      gate.stdout?.on('data', (c) => {
        out += c;
        const m = /GATE_LISTENING http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
        if (m) resolve(Number(m[1]));
      });
    });
    password = fs.readFileSync(path.join(secrets, 'UI_TOKEN'), 'utf8').trim();
    assert.ok(!out.includes(password), 'the generated password must not be logged');
  }, 20_000);
  afterAll(() => {
    gate?.kill();
    for (const s of [upstream, jwks]) {
      s.closeAllConnections();
      s.close();
    }
    fs.rmSync(secrets, { recursive: true, force: true });
  });

  const call = (headers: http.OutgoingHttpHeaders, p = '/api/runs', method = 'GET', body?: string) =>
    new Promise<{ code: number; headers: http.IncomingHttpHeaders; body: string; complete: boolean }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: gatePort, path: p, method, headers }, (res) => {
        let text = '';
        res.on('data', (c) => {
          text += c;
        });
        res.on('error', () => {});
        res.on('close', () => resolve({ code: res.statusCode ?? 0, headers: res.headers, body: text, complete: res.complete }));
      });
      r.on('error', reject);
      r.end(body);
    });

  it('generates its password with mode 0600', () => {
    assert.ok(password.length >= 32);
    assert.equal(fs.statSync(path.join(secrets, 'UI_TOKEN')).mode & 0o777, 0o600);
  });

  it('answers 401 and forwards nothing without valid credentials', async () => {
    const forged = mint(stranger);
    const denied: Record<string, http.OutgoingHttpHeaders> = {
      none: {},
      'wrong password': basic('admin', 'nope'),
      'wrong user': basic('root', password),
      'empty password': basic('admin', ''),
      'no colon': { authorization: `Basic ${Buffer.from(password).toString('base64')}` },
      'other scheme': { authorization: `Bearer ${password}` },
      'forged assertion': { 'cf-access-jwt-assertion': forged },
      'garbage assertion': { 'cf-access-jwt-assertion': 'x.y.z' },
      'wrong audience': { 'cf-access-jwt-assertion': mint(privateKey, { aud: ['b'] }) },
      'assertion without exp': { 'cf-access-jwt-assertion': mint(privateKey, { exp: undefined }) },
      'forged assertion and wrong password': { 'cf-access-jwt-assertion': forged, ...basic('admin', 'nope') },
    };
    for (const [name, headers] of Object.entries(denied)) {
      const r = await call(headers);
      assert.equal(r.code, 401, name);
      assert.match(String(r.headers['www-authenticate']), /^Basic /, name);
    }
    assert.equal(seen.length, 0);
  });

  it('forwards with the password, keeping Host, Origin, method and body', async () => {
    const headers = { ...basic('admin', password), host: 'qa.example.test', origin: 'https://qa.example.test' };
    const r = await call(headers, '/api/runs?x=1', 'POST', '{"a":1}');
    assert.deepEqual([r.code, r.body, r.headers['x-upstream']], [201, 'console', 'yes']);
    const got = seen.at(-1);
    assert.deepEqual([got?.method, got?.url, got?.body], ['POST', '/api/runs?x=1', '{"a":1}']);
    assert.deepEqual([got?.headers.host, got?.headers.origin], ['qa.example.test', 'https://qa.example.test']);
  });

  it('logs why logins are refused, once per reason', () => {
    const count = (s: string) => out.split(s).length - 1;
    assert.equal(count('refused: wrong user name or password'), 1);
    assert.equal(count('not accepted: its signature is wrong'), 1);
    assert.equal(count('not accepted: it is for another application'), 1);
    assert.ok(!out.includes(password));
  });

  it('refuses half a Cloudflare Access configuration', () => {
    const start = (env: Record<string, string>) =>
      spawnSync(process.execPath, [GATE], {
        env: { PATH: process.env.PATH, SECRETS_DIR: secrets, GATE_BIND: '127.0.0.1:0', ...env },
        encoding: 'utf8',
      });
    for (const env of [
      { GATE_ACCESS_TEAM_DOMAIN: TEAM },
      { GATE_ACCESS_AUD: AUD },
      { GATE_ACCESS_TEAM_DOMAIN: 'x y', GATE_ACCESS_AUD: AUD },
    ]) {
      const r = start(env as Record<string, string>);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /GATE_ACCESS_TEAM_DOMAIN/);
    }
  }, 20_000);

  it('lets a valid Access assertion through without a password', async () => {
    assert.equal((await call({ 'cf-access-jwt-assertion': mint() })).code, 201);
  });

  it('ends the response when the console dies mid-stream, so an EventSource reconnects', async () => {
    const r = await call(basic('admin', password), '/dies');
    assert.equal(r.body, 'data: 1\n\n');
    assert.equal(r.complete, false);
  });
});
