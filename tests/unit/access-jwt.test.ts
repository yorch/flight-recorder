import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createJwksCache, type Jwks, kidOf, verifyAccessJwt } from '../../scripts/access-jwt.ts';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };
const KID = 'test-key-1';
const jwks: Jwks = { keys: [{ ...jwk, kid: KID, alg: 'RS256' }] };
const TEAM = 'example.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const NOW = 1_700_000_000_000;

const b64url = (b: Buffer | string): string => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function mint(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key: crypto.KeyObject = privateKey): string {
  const h = b64url(JSON.stringify({ alg: 'RS256', kid: KID, typ: 'JWT', ...header }));
  const p = b64url(
    JSON.stringify({
      iss: `https://${TEAM}`,
      aud: [AUD],
      exp: Math.floor(NOW / 1000) + 600,
      iat: Math.floor(NOW / 1000),
      email: 'someone@example.test',
      ...claims,
    }),
  );
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key);
  return `${h}.${p}.${b64url(sig)}`;
}

const opts = { teamDomain: TEAM, aud: AUD, now: NOW };

describe('verifyAccessJwt', () => {
  it('accepts a properly signed assertion', () => {
    const claims = verifyAccessJwt(mint(), jwks, opts);
    assert.ok(claims);
    assert.equal(claims.email, 'someone@example.test');
  });

  it('accepts a string aud that matches', () => {
    assert.ok(verifyAccessJwt(mint({ aud: AUD }), jwks, opts));
  });

  it('rejects a tampered payload', () => {
    const [h, , s] = mint().split('.');
    const forged = b64url(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], exp: 9_999_999_999, email: 'admin@example.test' }));
    assert.equal(verifyAccessJwt(`${h}.${forged}.${s}`, jwks, opts), null);
  });

  it('rejects a token signed by another key', () => {
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    assert.equal(verifyAccessJwt(mint({}, {}, other), jwks, opts), null);
  });

  it('rejects the wrong audience', () => {
    assert.equal(verifyAccessJwt(mint({ aud: ['b'.repeat(64)] }), jwks, opts), null);
  });

  it('rejects the wrong issuer', () => {
    assert.equal(verifyAccessJwt(mint({ iss: 'https://evil.cloudflareaccess.com' }), jwks, opts), null);
  });

  it('rejects an expired token', () => {
    assert.equal(verifyAccessJwt(mint({ exp: Math.floor(NOW / 1000) - 3600 }), jwks, opts), null);
  });

  it('rejects a token without a numeric exp', () => {
    assert.equal(verifyAccessJwt(mint({ exp: undefined }), jwks, opts), null);
    assert.equal(verifyAccessJwt(mint({ exp: '9999999999' }), jwks, opts), null);
  });

  it('rejects a token that is not valid yet, beyond the leeway', () => {
    assert.equal(verifyAccessJwt(mint({ nbf: NOW / 1000 + 120 }), jwks, opts), null);
    assert.ok(verifyAccessJwt(mint({ nbf: NOW / 1000 + 30 }), jwks, opts));
  });

  it('rejects another alg even when the RS256 signature is valid', () => {
    for (const alg of ['RS512', 'HS256', 'none', undefined]) assert.equal(verifyAccessJwt(mint({}, { alg }), jwks, opts), null);
  });

  it('rejects an unknown kid', () => {
    assert.equal(verifyAccessJwt(mint({}, { kid: 'other' }), jwks, opts), null);
  });

  it('rejects alg none and unsigned tokens', () => {
    const [h, p] = mint().split('.');
    assert.equal(verifyAccessJwt(`${h}.${p}.`, jwks, opts), null);
    const noneHeader = b64url(JSON.stringify({ alg: 'none', kid: KID }));
    assert.equal(verifyAccessJwt(`${noneHeader}.${p}.`, jwks, opts), null);
  });

  it('tells the operator why, without quoting the assertion', () => {
    const why = (token: string, over = {}) => {
      let reason = '';
      const onReject = (r: string) => {
        reason = r;
      };
      assert.equal(verifyAccessJwt(token, jwks, { teamDomain: TEAM, aud: AUD, now: NOW, onReject, ...over }), null);
      return reason;
    };
    assert.match(why(mint({ exp: 1 })), /expired/);
    assert.match(why(mint({ aud: ['evil'] })), /another application \(check GATE_ACCESS_AUD\)$/);
    assert.match(why(mint({ iss: 'https://evil' })), /another team/);
    assert.match(why(mint({}, { kid: 'evil' })), /not one of the team's keys/);
    assert.match(why('x'), /not a JWT/);
  });

  it('rejects garbage and truncated input', () => {
    for (const bad of ['', 'a.b', 'a.b.c', 'not-a-jwt', '....']) assert.equal(verifyAccessJwt(bad, jwks, opts), null);
  });

  it('rejects a key whose x5c entry is not a certificate', () => {
    assert.equal(verifyAccessJwt(mint(), { keys: [{ kty: 'RSA', kid: KID, x5c: ['bm90LWEtY2VydA=='] }] }, opts), null);
  });

  it('accepts a key with no x5c, using n/e', () => {
    assert.ok(verifyAccessJwt(mint(), { keys: [{ ...jwk, kid: KID }] }, opts));
  });

  it('ignores a key of the wrong type', () => {
    assert.equal(verifyAccessJwt(mint(), { keys: [{ kty: 'EC', kid: KID }] }, opts), null);
  });
});

describe('createJwksCache', () => {
  const MIN = 60_000;
  const setup = () => {
    const s = { t: 0, loads: 0, fail: false, kids: ['a'] };
    const get = createJwksCache(
      async () => {
        s.loads += 1;
        if (s.fail) throw new Error('down');
        return { keys: s.kids.map((kid) => ({ kid, kty: 'RSA' })) };
      },
      () => s.t,
    );
    return { s, get };
  };

  it('caches for an hour and shares one fetch between concurrent requests', async () => {
    const { s, get } = setup();
    await Promise.all([get('a'), get('a'), get('a')]);
    s.t = 59 * MIN;
    await get('a');
    assert.equal(s.loads, 1);
    s.t = 61 * MIN;
    await get('a');
    assert.equal(s.loads, 2);
  });

  it('refetches at once for a rotated key, but not for every unknown kid', async () => {
    const { s, get } = setup();
    await get('a');
    s.t = MIN;
    s.kids = ['b'];
    assert.equal((await get('b'))?.keys[0].kid, 'b');
    for (let i = 0; i < 5; i++) await get(`junk${i}`);
    assert.equal(s.loads, 2);
  });

  it('keeps old keys through an outage, for a day at most', async () => {
    const { s, get } = setup();
    await get('a');
    s.fail = true;
    s.t = 23 * 60 * MIN;
    assert.ok(await get('a'));
    s.t = 25 * 60 * MIN;
    assert.equal(await get('a'), null);
  });

  it('kidOf reads the header without trusting it', () => {
    assert.equal(kidOf(mint()), KID);
    assert.equal(kidOf('garbage'), null);
    assert.equal(kidOf(''), null);
  });
});
