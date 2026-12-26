import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page, Request } from 'playwright-core';
import { testRegex } from '../../src/bounded-regex.ts';
import { EventLog } from '../../src/events.ts';
import { NetworkLog, networkEntries } from '../../src/network.ts';
import { ScreenRecorder } from '../../src/recorder.ts';
import { _resetSecrets, loadSecrets } from '../../src/secrets.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
const PATH = process.env.PATH;
afterEach(() => {
  _resetSecrets();
  process.env.PATH = PATH;
});

function secret(name: string, value: string): string {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, name), value);
  loadSecrets([name], dir);
  return dir;
}

describe('EventLog redaction', () => {
  it('redacts free text in memory and on disk, and leaves enum fields alone', async () => {
    const dir = secret('PW', 'click');
    const file = path.join(dir, 'events.jsonl');
    const log = new EventLog(file);
    log.emit({ type: 'ACTION_START', step_id: 's1', label: 'Type click', action: 'click', mode: 'ELEMENT' });
    log.emit({ type: 'ACTION_END', step_id: 's1', status: 'FAILED', error: 'no click', notes: 'click' });
    log.emit({ type: 'RUN_END', status: 'FAILED', summary: 'saw click' });
    await log.close();
    log.emit({ type: 'RECORDING_STOP' }); // late, from abandoned work: dropped, not a write-after-end error
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.split('click').length - 1, 1);
    assert.match(text, /"label":"Type {{secret:PW}}","action":"click"/);
    assert.match(text, /"summary":"saw {{secret:PW}}"/);
    assert.equal(log.events.length, 3);
    assert.ok(!JSON.stringify(log.events[1]).includes('click'));
  });
});

describe('NetworkLog redaction', () => {
  it('redacts encoded values and quotes, and keeps the line valid JSON for a numeric secret', async () => {
    for (const [value, url] of [
      ['qa+1@example.test', 'http://a.test/?e=qa%2B1%40example.test'],
      ['pa"ss', 'http://a.test/?p=pa%22ss'],
      ['200', 'http://a.test/?pin=200'],
    ]) {
      const dir = secret('PW', value);
      const file = path.join(dir, 'network.jsonl');
      const log = new NetworkLog(file);
      const on = new Map<string, (r: unknown) => void>();
      log.attach({ on: (e: string, cb: (r: unknown) => void) => on.set(e, cb) } as unknown as Page);
      const request = {
        method: () => 'GET',
        url: () => url,
        resourceType: () => 'document',
        headers: () => ({ referer: `http://a.test/${value}` }),
        timing: () => ({ responseEnd: 200 }),
        response: async () => ({ status: () => 200, headers: () => ({}), fromServiceWorker: () => false }),
      } as unknown as Request;
      on.get('request')?.(request);
      on.get('requestfinished')?.(request);
      await log.close();
      const entry = JSON.parse(fs.readFileSync(file, 'utf8')) as { url: string; status: number; headers_out: { referer: string } };
      assert.match(entry.url, /{{secret:PW}}$/);
      assert.equal(entry.headers_out.referer, 'http://a.test/{{secret:PW}}');
      assert.equal(entry.status, 200);
    }
  });

  it('leaves the model API tunnel out of the proxy fallback', () => {
    const access = [
      '1761800000.123 172.18.0.2 172.18.0.3:3128 GET http://app.test/ 200 TCP_MISS',
      '1761800001.500 172.18.0.2 172.18.0.3:3129 CONNECT api.anthropic.com:443 200 TCP_TUNNEL',
    ].join('\n');
    assert.deepEqual(
      networkEntries(null, access).entries.map((e) => e.url),
      ['http://app.test/'],
    );
    assert.equal(networkEntries(null, access.split('\n')[1]).source, 'none');
  });
});

describe('testRegex', () => {
  it('matches, rejects invalid patterns and interrupts catastrophic ones', () => {
    assert.equal(testRegex('/posts/\\d+$', 'http://a.test/posts/12'), true);
    assert.equal(testRegex('^/x', 'http://a.test/'), false);
    assert.throws(() => testRegex('(', ''), SyntaxError);
    const t = Date.now();
    assert.throws(() => testRegex('(a+)+$', `${'a'.repeat(60)}!`, 100), /took longer than 100 ms/);
    assert.ok(Date.now() - t < 5_000);
  });
});

describe('ScreenRecorder failure', () => {
  const recorder = () => new ScreenRecorder({ display: ':0', width: 10, height: 10, fps: 5 });
  const fakeFfmpeg = (script: string) => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'ffmpeg'), `#!/bin/sh\necho "Input #0, x11grab, start: 12.5" >&2\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${dir}:${PATH}`;
    return dir;
  };

  it('reports ffmpeg dying mid-run, and stop() still returns', async () => {
    const dir = fakeFfmpeg('sleep 0.2; exit 3');
    const rec = recorder();
    assert.equal(await rec.start(path.join(dir, 'o.mkv'), path.join(dir, 'log')), 12_500);
    assert.equal(rec.failure, null);
    for (let i = 0; i < 100 && !rec.failure; i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(rec.failure ?? '', /exited early \(code 3\)/);
    await rec.stop();
  });

  it('does not report a requested stop', async () => {
    const dir = fakeFfmpeg('read -r _; exit 0');
    const rec = recorder();
    await rec.start(path.join(dir, 'o.mkv'), path.join(dir, 'log'));
    await rec.stop();
    assert.equal(rec.failure, null);
  });

  it('rejects start() when ffmpeg cannot be spawned, and stop() still returns', async () => {
    const dir = tmp();
    process.env.PATH = dir;
    const rec = recorder();
    await assert.rejects(rec.start(path.join(dir, 'o.mkv'), path.join(dir, 'log')));
    await rec.stop();
  });
});
