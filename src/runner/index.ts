import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitHostPort } from '../host-port.ts';
import { createRunnerHandler } from './http.ts';
import { prepareArtifactRoot, prepareRequestRoot, RunManager } from './manager.ts';
import { StateStore } from './state.ts';
import { loadOrCreateToken } from './token.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dataDir = path.resolve(process.env.RUNNER_DATA_DIR ?? path.join(ROOT, 'data'));
const stateDir = path.resolve(process.env.RUNNER_STATE_DIR ?? path.join(ROOT, '.runner'));
const secretsDir = path.resolve(process.env.SECRETS_DIR ?? path.join(ROOT, 'secrets'));
const maxConcurrent = Math.max(1, Number(process.env.MAX_CONCURRENT_RUNS ?? 2) || 2);
const extraComposeFiles = (process.env.COMPOSE_OVERLAYS ?? '') // same convention as run-test.sh
  .split(/\s+/)
  .filter(Boolean);
const cancelGraceMs = Number(process.env.RUNNER_CANCEL_GRACE_MS ?? 30_000) || 30_000;

const fail = (err: unknown): never => {
  console.error(`runner: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
};
if (stateDir === dataDir || stateDir.startsWith(`${dataDir}${path.sep}`)) {
  fail('RUNNER_STATE_DIR must be outside the data directory, which the ui container can write to');
}
const { host, port } = (() => {
  try {
    return splitHostPort(process.env.RUNNER_BIND ?? '', { host: '127.0.0.1', port: 7071 });
  } catch (err) {
    return fail(err);
  }
})();
try {
  new StateStore(stateDir).lock();
  prepareRequestRoot(dataDir);
  prepareArtifactRoot(ROOT);
} catch (err) {
  fail(err);
}

const { token, generated } = loadOrCreateToken(secretsDir);
if (generated) {
  console.log(
    `runner: generated a new RUNNER_TOKEN in ${path.join(secretsDir, 'RUNNER_TOKEN')} (mode 0600) — give that file to the ui container`,
  );
}

const manager = new RunManager({
  root: ROOT,
  stateDir,
  secretsDir,
  maxConcurrent,
  extraComposeFiles,
  env: process.env,
  cancelGraceMs,
});

const handler = createRunnerHandler({ token, dataDir, manager });
const server = http.createServer((req, res) => {
  handler(req, res).catch((err) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(err) }));
  });
});

server.on('error', fail); // e.g. EADDRINUSE, before any run is touched
server.listen(port, host, () => {
  manager.recover();
  const addr = server.address();
  const actual = typeof addr === 'object' && addr ? addr.port : port;
  console.log(`RUNNER_LISTENING http://${host}:${actual} (data=${dataDir}, max=${maxConcurrent})`);
});

let stopping = false;
const stop = (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`runner: ${signal} received — cancelling in-flight runs and removing their containers`);
  server.close();
  manager
    .shutdown()
    .catch(() => {})
    .finally(() => process.exit(0));
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGHUP', () => stop('SIGHUP')); // terminal closed
