import { describe, expect, it } from 'vitest';
import { emptyForm, validateForm } from './newRun.ts';

const form = { ...emptyForm(), instructions: 'x', startUrl: 'http://app.test/', model: 'stub' };
const check = (patch: Partial<typeof form>) => validateForm({ ...form, ...patch }, []);

describe('validateForm', () => {
  it('accepts ports 1 to 65535 only', () => {
    for (const p of ['1', '65535'])
      expect(check({ hosts: `a.test:${p}`, origins: `https://b.test:${p}/`, startUrl: `http://c.test:${p}/x` })).toEqual({});
    for (const p of ['0', '65536', '99999'])
      expect(Object.keys(check({ hosts: `a.test:${p}`, origins: `https://b.test:${p}`, startUrl: `http://c.test:${p}/` }))).toEqual([
        'f-start',
        'f-hosts',
        'f-origins',
      ]);
  });

  it('refuses a start URL that carries a sign-in', () => {
    expect(check({ startUrl: 'https://me:pw@app.test/' })['f-start']).toMatch(/Remove the user name/);
    expect(check({ startUrl: 'https://me@app.test/' })['f-start']).toBeTruthy();
  });

  it('checks the shape of a stub script', () => {
    const stub = (v: unknown) => check({ stubScript: JSON.stringify(v) })['f-stub'];
    expect(stub({ turns: [] })).toBeUndefined();
    expect(stub({ turns: [{ action: { kind: 'done' } }] })).toBeUndefined();
    for (const v of [{ hello: 1 }, [], 7, null]) expect(stub(v)).toMatch(/“turns” list/);
    expect(stub({ turns: [{ action: { kind: 'done' } }, { action: {} }] })).toMatch(/^Turn 2 /);
  });
});
