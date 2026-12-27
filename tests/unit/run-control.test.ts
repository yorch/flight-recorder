import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { abortAfter, RunCancelled, raceAbort, watchCancel } from '../../src/agent/abort.ts';
import { Budget, BudgetExceeded } from '../../src/agent/budget.ts';
import { postJson } from '../../src/agent/providers/http.ts';
import { parseModelId, parseTestSpec } from '../../src/config.ts';

const never = () => new Promise<never>(() => {});

describe('raceAbort / watchCancel', () => {
  it('passes results through and rejects with the reason on abort', async () => {
    assert.equal(
      await raceAbort(
        Promise.resolve(1),
        abortAfter(1000, () => new Error('late')),
      ),
      1,
    );
    await assert.rejects(
      raceAbort(
        never(),
        abortAfter(5, () => new Error('late')),
      ),
      /late/,
    );
    await assert.rejects(raceAbort(Promise.resolve(1), AbortSignal.abort(new RunCancelled())), RunCancelled);
  });
  it('a timer beyond the 32-bit limit does not fire at once', async () => {
    const signal = abortAfter(2 ** 40, () => new Error('x'));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(signal.aborted, false);
  });
  it('aborts once the cancel marker appears', async () => {
    let asked: string | null = null;
    const ctl = new AbortController();
    const stop = watchCancel(ctl, () => asked, 5);
    asked = 'The runner was stopped.';
    await assert.rejects(raceAbort(never(), ctl.signal), { constructor: RunCancelled, message: 'The runner was stopped.' });
    stop();
  });
});

describe('Budget wall clock', () => {
  it('does not run while paused for approval', () => {
    let t = 0;
    const b = new Budget({ timeout_s: 10, now: () => t });
    t = 4_000;
    b.pause();
    t = 700_000;
    b.check();
    b.resume();
    t += 5_000;
    b.check();
    t += 1_001;
    assert.throws(() => b.check(), BudgetExceeded);
  });
  it('deadline() interrupts work that never returns', async () => {
    await assert.rejects(raceAbort(never(), new Budget({ timeout_s: 0.01 }).deadline()), BudgetExceeded);
  });
});

describe('postJson cancellation', () => {
  it('stops the request in flight without retrying', async () => {
    let calls = 0;
    const ctl = new AbortController();
    const fetchFn = ((_url: string, init: RequestInit) => {
      calls += 1;
      queueMicrotask(() => ctl.abort(new RunCancelled()));
      return new Promise((_r, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    }) as unknown as typeof fetch;
    await assert.rejects(postJson(fetchFn, 'http://x', {}, {}, { signal: ctl.signal }), RunCancelled);
    assert.equal(calls, 1);
  });
  it('stops a retry wait', async () => {
    const fetchFn = (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch;
    const signal = abortAfter(10, () => new RunCancelled());
    await assert.rejects(postJson(fetchFn, 'http://x', {}, {}, { signal, sleep: never }), RunCancelled);
  });
});

describe('TestSpec strictness', () => {
  const base = { name: 't', start_url: 'http://x/', goal: 'g' };
  const secret = (name: string, origin = 'http://x') => ({ ...base, secrets: { [name]: { origins: [origin], input_types: ['text'] } } });
  it('rejects unknown keys, empty expect, invalid regex, and reserved or malformed secret names', () => {
    for (const bad of [
      { ...base, expects: [] },
      { ...base, expect: [] },
      { ...base, expect: [{ kind: 'url', matches: '(' }] },
      { ...base, expect: [{ kind: 'visible', role: 'r', name: 'n', nmae: 1 }] },
      secret('OPENAI_API_KEY'),
      secret('UI_TOKEN'),
      secret('../PW'),
      secret('PW', 'http://x/login'),
    ]) {
      assert.throws(() => parseTestSpec(bad), JSON.stringify(bad));
    }
  });
  it('normalises origins to what location.origin reports', () => {
    const spec = parseTestSpec({ ...secret('PW', 'https://App.test:443/'), allowed_origins: ['http://X:80/'] });
    assert.deepEqual(spec.secrets?.PW.origins, ['https://app.test']);
    assert.deepEqual(spec.allowed_origins, ['http://x']);
  });
  it('parseModelId splits at the first slash', () => {
    assert.deepEqual(parseModelId('stub//a/b.json'), { provider: 'stub', model: '/a/b.json' });
    for (const bad of ['stub', '/x', 'anthropic/']) assert.throws(() => parseModelId(bad), /<provider>\/<model-id>/);
  });
});
