#!/usr/bin/env node
/**
 * Public gate for the control plane.
 *
 * SPEC §16.2 keeps the API on localhost and the UI has no user auth of its own, so
 * anything tunnelled to :7070 must be gated first. This process enforces HTTP basic
 * auth (credentials in ./secrets, never logged) and streams every request to the UI,
 * preserving Host and Origin so the §16.2 guards still see the tunnel hostname.
 *
 * The password lives in ./secrets/UI_TOKEN: the API server already ignores that name
 * when it lists run credentials, so the gate password can never be selected as a
 * secret for a run to type into a page.
 *
 * Cloudflare Access sits in front of the same origin. When it does, it adds a signed
 * `Cf-Access-Jwt-Assertion` to every forwarded request; a request carrying a valid one
 * skips basic auth (no second prompt), and everything else still has to present it. The
 * signature check keeps the shortcut from being a header a client can forge.
 *
 * Env: GATE_ACCESS_TEAM_DOMAIN (e.g. example.cloudflareaccess.com), GATE_ACCESS_AUD (the
 * application's AUD tag), GATE_ACCESS_JWKS_URL (override for tests).
 *
 * Exit codes: 0 stopped by signal, 2 misconfiguration.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { splitHostPort } from '../src/host-port.ts';
import { createJwksCache, type Jwks, kidOf, verifyAccessJwt } from './access-jwt.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function address(name: string, port: number): { host: string; port: number } {
  try {
    return splitHostPort(process.env[name] ?? '', { host: '127.0.0.1', port });
  } catch (err) {
    console.error(`gate: ${name}: ${(err as Error).message}`);
    process.exit(2);
  }
}

const listen = address('GATE_BIND', 7072); // port 0: any free port
const upstreamAddr = address('GATE_UPSTREAM', 7070);
const secretsDir = process.env.SECRETS_DIR ?? path.join(ROOT, 'secrets');

const readSecret = (file: string): string => {
  try {
    return fs.readFileSync(path.join(secretsDir, file), 'utf8').trim();
  } catch {
    return '';
  }
};

/** Generates the tunnel password on first start: 24 random bytes, mode 0600. */
function password(): string {
  const existing = readSecret('UI_TOKEN');
  if (existing) return existing;
  const file = path.join(secretsDir, 'UI_TOKEN');
  const generated = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(secretsDir, { recursive: true });
  fs.writeFileSync(file, `${generated}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`gate: generated ${file} (mode 0600) — share it out of band, never through the tunnel`);
  return generated;
}

const user = process.env.GATE_USER || 'admin';
const pass = process.env.GATE_PASSWORD || password();

const digest = (s: string): Buffer => crypto.createHash('sha256').update(s).digest();
const wantUser = digest(user);
const wantPass = digest(pass);

function authorized(header: string | undefined): boolean {
  if (!header?.toLowerCase().startsWith('basic ')) return false;
  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  const at = decoded.indexOf(':');
  if (at < 0) return false;
  return crypto.timingSafeEqual(digest(decoded.slice(0, at)), wantUser) && crypto.timingSafeEqual(digest(decoded.slice(at + 1)), wantPass);
}

const accessTeam = (process.env.GATE_ACCESS_TEAM_DOMAIN ?? '')
  .trim()
  .toLowerCase()
  .replace(/^https:\/\//, '')
  .replace(/\/$/, '');
const accessAud = (process.env.GATE_ACCESS_AUD ?? '').trim();
if (Boolean(accessTeam) !== Boolean(accessAud)) {
  console.error('gate: set both GATE_ACCESS_TEAM_DOMAIN and GATE_ACCESS_AUD, or neither (basic auth only)');
  process.exit(2);
}
if (accessTeam && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(accessTeam)) {
  console.error('gate: GATE_ACCESS_TEAM_DOMAIN must be a host name such as example.cloudflareaccess.com');
  process.exit(2);
}

const REFUSAL_LOG_MS = 60_000;
const refusals = new Map<string, number>();
/** Why a login failed, for the operator; each reason at most once a minute, since anyone can cause one. */
function logRefusal(reason: string): void {
  const now = Date.now();
  if (now - (refusals.get(reason) ?? Number.NEGATIVE_INFINITY) < REFUSAL_LOG_MS) return;
  refusals.set(reason, now);
  console.log(`gate: refused: ${reason}`);
}
const refuseAssertion = (reason: string): void => logRefusal(`the Cloudflare Access assertion was not accepted: ${reason}`);
const accessJwksUrl = process.env.GATE_ACCESS_JWKS_URL || (accessTeam ? `https://${accessTeam}/cdn-cgi/access/certs` : '');

const jwksFor = createJwksCache(async () => {
  try {
    const res = await fetch(accessJwksUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`JWKS ${res.status}`);
    const body = (await res.json()) as Jwks;
    if (!Array.isArray(body?.keys)) throw new Error('JWKS has no keys');
    return body;
  } catch (err) {
    console.log(`gate: could not load Access JWKS from ${accessJwksUrl}: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
});

/** True when Cloudflare Access vouched for this request (valid, signed assertion). */
async function viaAccess(header: string | string[] | undefined): Promise<boolean> {
  if (!accessTeam || !accessAud || typeof header !== 'string' || header === '') return false;
  const kid = kidOf(header);
  if (!kid) refuseAssertion('it is not a JWT');
  const keys = kid ? await jwksFor(kid) : null;
  if (!keys) return false; // the key loader has logged why
  return verifyAccessJwt(header, keys, { teamDomain: accessTeam, aud: accessAud, onReject: refuseAssertion }) !== null;
}

const server = http.createServer((req, res) => {
  const deny = (): void => {
    res.writeHead(401, {
      'www-authenticate': 'Basic realm="flight recorder", charset="UTF-8"',
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end('authentication required\n');
  };

  const forward = (): void => {
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-host'] = req.headers.host ?? '';
    headers['x-forwarded-for'] = req.socket.remoteAddress ?? '';

    const proxy = http.request({ host: upstreamAddr.host, port: upstreamAddr.port, method: req.method, path: req.url, headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      // Ends the client's response when the upstream dies mid-stream, so an EventSource reconnects.
      pipeline(up, res, () => {});
    });
    proxy.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`upstream error: ${err.message}\n`);
      } else {
        res.destroy();
      }
    });
    req.on('aborted', () => proxy.destroy());
    res.on('close', () => proxy.destroy());
    req.pipe(proxy);
  };

  viaAccess(req.headers['cf-access-jwt-assertion'])
    .then((ok) => {
      if (ok || authorized(req.headers.authorization)) forward();
      else {
        if (req.headers.authorization) logRefusal('wrong user name or password');
        deny();
      }
    })
    .catch(() => deny());
});

server.listen(listen.port, listen.host, () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : listen.port;
  const access = accessTeam && accessAud ? `, access=${accessTeam} aud=${accessAud.slice(0, 8)}…` : '';
  console.log(`GATE_LISTENING http://${listen.host}:${port} -> http://${upstreamAddr.host}:${upstreamAddr.port} (user=${user}${access})`);
});

const stop = (signal: string): void => {
  console.log(`gate: ${signal} received — closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
