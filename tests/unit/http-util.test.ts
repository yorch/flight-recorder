import { afterAll, beforeAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as z from 'zod';
import { errorText, formatZodError, HttpError, json, readBody } from '../../src/http-util.ts';

describe('formatZodError', () => {
  const schema = z.object({ hosts: z.array(z.string().refine((h) => !h.includes(' '), { error: 'invalid host' })), n: z.number() });
  const issuesOf = (v: unknown) => {
    const r = schema.safeParse(v);
    assert.ok(!r.success);
    return r.error;
  };
  it('renders field[0]: message, quoting the offending string only when given the input', () => {
    const bad = { hosts: ['ok', 'bad host'], n: 'x' };
    assert.equal(formatZodError(issuesOf(bad)), 'hosts[1]: invalid host; n: expected number, received string');
    assert.match(formatZodError(issuesOf(bad), bad), /^hosts\[1\]: invalid host \('bad host'\); /);
  });
  it('caps the list', () => {
    const hosts = Array.from({ length: 8 }, () => 'a b');
    assert.match(formatZodError(issuesOf({ hosts, n: 1 })), /hosts\[4\]: invalid host; and 3 more$/);
  });
  it('errorText handles zod, plain errors and other values', () => {
    assert.equal(errorText(issuesOf({ hosts: ['a b'], n: 1 })), 'hosts[0]: invalid host');
    assert.equal(errorText(new Error('boom')), 'boom');
    assert.equal(errorText('text'), 'text');
  });
});

describe('readBody', () => {
  const server = http.createServer((req, res) => {
    readBody(req, 1000, 200).then(
      (b) => json(res, 200, { bytes: b.length }),
      (err) => json(res, err instanceof HttpError ? err.code : 500, { error: err.message }),
    );
  });
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  const post = (headers: http.OutgoingHttpHeaders, send: (r: http.ClientRequest) => void) =>
    new Promise<{ code: number; body: string }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'POST', headers }, (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => resolve({ code: res.statusCode ?? 0, body }));
      });
      r.on('error', reject);
      send(r);
    });

  it('returns a body within the cap', async () => {
    assert.deepEqual(await post({}, (r) => r.end('x'.repeat(1000))), { code: 200, body: '{"bytes":1000}' });
  });
  it('answers an oversized upload with 413, not a connection reset', async () => {
    const big = Buffer.alloc(8 * 1024 * 1024);
    for (const headers of [{ 'content-length': big.length }, { 'transfer-encoding': 'chunked' }]) {
      const r = await post(headers, (q) => q.end(big));
      assert.equal(r.code, 413);
      assert.match(r.body, /too large/);
    }
  });
  it('stops waiting for a client that never finishes sending', async () => {
    const r = await post({ 'content-length': 5000 }, (q) => q.write('x'));
    assert.equal(r.code, 413);
  });
});
