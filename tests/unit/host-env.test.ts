import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadTestSpec } from '../../src/config.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-env-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** scripts/host-env.sh with stand-ins for `uname`, `id` and `docker` first in PATH. */
function hostEnv(o: { kernel?: string; os?: string; gateway?: string; env?: Record<string, string> }): Record<string, string> {
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('uname', `echo ${o.kernel ?? 'Linux'}`);
  stub('id', '[ "$1" = -u ] && echo 1001 || echo 1002');
  stub(
    'docker',
    `case "$1" in info) echo '${o.os ?? 'Ubuntu'}' ;; *) ${o.gateway === '' ? 'exit 1' : `echo ${o.gateway ?? '172.17.0.1'}`} ;; esac`,
  );
  const out = execFileSync('sh', ['scripts/host-env.sh'], {
    env: { PATH: `${dir}:${process.env.PATH}`, ...o.env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return Object.fromEntries([...out.matchAll(/^export (\w+)='(.*)'$/gm)].map((m) => [m[1], m[2]]));
}

describe('scripts/host-env.sh', () => {
  const user = { UI_UID: '1001', UI_GID: '1002' };
  it('binds the runner to the docker bridge and runs the console as the host user', () => {
    assert.deepEqual(hostEnv({ gateway: '10.200.0.1' }), { RUNNER_BIND: '10.200.0.1:7071', ...user });
  });
  it('leaves the bind address alone where the bridge is not on this host', () => {
    assert.deepEqual(hostEnv({ os: 'Docker Desktop' }), user);
    assert.deepEqual(hostEnv({ gateway: '' }), user);
  });
  it('keeps what is set, and prints nothing off Linux', () => {
    assert.deepEqual(hostEnv({ env: { RUNNER_BIND: '1.2.3.4:1', UI_UID: '5', UI_GID: '6' } }), {});
    assert.deepEqual(hostEnv({ kernel: 'Darwin' }), {});
  });
});

describe('loadTestSpec', () => {
  it('names the file and the field that is wrong', () => {
    const file = path.join(dir, 'spec.json');
    fs.writeFileSync(file, JSON.stringify({ name: 'x', goal: 'y', start_url: 'http://a.test/', allowed_hosts: ['bad host!'] }));
    assert.throws(
      () => loadTestSpec(file),
      /^Error: Invalid TestSpec .*spec\.json: allowed_hosts\[0\]: invalid allowed_hosts entry \(use .*\) \('bad host!'\)$/,
    );
    assert.throws(() => loadTestSpec(path.join(dir, 'none.json')), /Invalid TestSpec .*none\.json: ENOENT/);
  });
});
