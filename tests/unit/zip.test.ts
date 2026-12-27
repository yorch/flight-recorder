import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { sendZip } from '../../src/server/zip.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zip-test-'));

/** Serves one zip and returns what a client received. */
async function download(dir: string, name: string): Promise<{ headers: Headers; body: Buffer }> {
  const server = http.createServer((_req, res) => void sendZip(res, dir, name));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    return { headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
  } finally {
    server.close();
  }
}

describe('sendZip', () => {
  it('writes an archive other tools accept, with every file but no links', async () => {
    const dir = tmp();
    const big = Buffer.alloc(200_000, 'video');
    fs.mkdirSync(path.join(dir, 'screenshots'));
    fs.writeFileSync(path.join(dir, 'final.mp4'), big);
    fs.writeFileSync(path.join(dir, 'empty.log'), '');
    fs.writeFileSync(path.join(dir, 'screenshots', 'é.png'), 'png');
    fs.symlinkSync('/etc/hostname', path.join(dir, 'link'));
    const { headers, body } = await download(dir, 'r1');
    assert.equal(headers.get('content-disposition'), 'attachment; filename="r1.zip"');
    assert.equal(body.length, Number(headers.get('content-length')));

    const out = tmp();
    fs.writeFileSync(path.join(out, 'r1.zip'), body);
    const script =
      'import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i.filename:i.file_size for i in z.infolist()}))';
    const listed = JSON.parse(execFileSync('python3', ['-I', '-c', script, path.join(out, 'r1.zip')], { encoding: 'utf8' }));
    assert.deepEqual(listed, { 'r1/empty.log': 0, 'r1/final.mp4': big.length, 'r1/screenshots/é.png': 3 });
  });

  it('a run without files is a 404', async () => {
    const res = {} as http.ServerResponse;
    await assert.rejects(sendZip(res, path.join(tmp(), 'gone'), 'r1'), /no files/);
  });
});
