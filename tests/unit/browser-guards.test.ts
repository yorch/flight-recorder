import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, errors } from 'playwright-core';
import { abortAfter, RunCancelled } from '../../src/agent/abort.ts';
import { Budget, BudgetExceeded } from '../../src/agent/budget.ts';
import type { Observation } from '../../src/agent/contract.ts';
import { type AgentContext, runAgent } from '../../src/agent/loop.ts';
import type { Cursor } from '../../src/cursor.ts';
import { EventLog, type TimelineEvent } from '../../src/events.ts';
import { AssertionFailure, checkExpectation, InteractionEngine } from '../../src/interaction.ts';
import { _resetSecrets, loadSecrets } from '../../src/secrets.ts';
import { DialogOpened, Session } from '../../src/session.ts';

const ORIGIN = 'http://app.test';
const SCREEN = { width: 100, height: 50 };
const never = () => new Promise<never>(() => {});
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const png = Buffer.from('png');

/** The parts of a Playwright page the harness touches; `over` replaces single methods. */
function fakePage(over: Record<string, unknown> = {}) {
  const frame = { url: () => page.address, isDetached: () => false, locator: () => ({ evaluateAll: async () => page.passwords }) };
  const page = Object.assign(new EventEmitter(), {
    address: `${ORIGIN}/`,
    passwords: [] as string[],
    closed: false,
    siblings: [] as unknown[],
    url: () => page.address,
    isClosed: () => page.closed,
    mainFrame: () => frame,
    frames: () => [frame],
    context: () => ({ pages: () => page.siblings }),
    waitForLoadState: async () => {},
    evaluate: async () => ({ sx: 0, sy: 0, w: SCREEN.width, h: SCREEN.height, dpr: 1 }),
    title: async () => 'T',
    screenshot: async (): Promise<Buffer> => png,
    ariaSnapshot: async () => '- generic',
    getByRef: () => el,
    getByRole: () => el,
    keyboard: { press: async (_k: string) => {}, type: async (_c: string, _o: { delay: number }) => {} },
    ...over,
  });
  const el = {
    count: async () => 1,
    scrollIntoViewIfNeeded: async () => {},
    boundingBox: async () => ({ x: 1, y: 1, width: 4, height: 4 }),
    click: async () => {},
    fill: async () => {},
    press: async () => {},
    waitFor: async () => {},
    innerText: async () => '',
    isVisible: async () => true,
  };
  return { page, el, frame };
}
type FakePage = ReturnType<typeof fakePage>['page'];

function openDialog(page: FakePage, type = 'confirm') {
  const answer = async () => {
    page.emit('dialogclosed', dialog);
  };
  const dialog = { type: () => type, message: () => 'Sure?', defaultValue: () => '', page: () => page, accept: answer, dismiss: answer };
  page.emit('dialog', dialog);
}

const realConnect = chromium.connectOverCDP;
afterEach(() => {
  chromium.connectOverCDP = realConnect;
});

async function setup(over: Record<string, unknown> = {}, signal: AbortSignal = new AbortController().signal) {
  const { page, el, frame } = fakePage(over);
  const context = Object.assign(new EventEmitter(), { pages: () => [page] });
  chromium.connectOverCDP = (async () => ({ contexts: () => [context] })) as unknown as typeof realConnect;
  const session = await Session.connect('http://cdp', SCREEN, [ORIGIN], () => false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guards-'));
  const log = new EventLog(path.join(dir, 'events.jsonl'));
  const engine = new InteractionEngine({
    session,
    log,
    screen: SCREEN,
    cursor: { glideTo: async () => {} } as unknown as Cursor,
    isAllowedUrl: () => true,
    signal,
  });
  const ends = () => log.events.filter((e): e is Extract<TimelineEvent, { type: 'ACTION_END' }> => e.type === 'ACTION_END');
  return { page, el, frame, context, session, dir, log, engine, ends, signal };
}

const DONE = { kind: 'done', status: 'PASSED', summary: '' };

/** Runs the agent with a model that always answers `action`; `seen` is the last observation it was given. */
async function agent(h: Awaited<ReturnType<typeof setup>>, action: object) {
  let seen: Observation | undefined;
  const outcome = await runAgent({
    engine: h.engine,
    session: h.session,
    log: h.log,
    signal: h.signal,
    budget: new Budget({}),
    screen: SCREEN,
    runDir: h.dir,
    spec: { name: 't', goal: 'g', start_url: `${ORIGIN}/`, allowed_origins: [ORIGIN] },
    assertions: [],
    stepDones: [],
    stepNotes: {},
    stepShots: new Map(),
    model: {
      id: 'm',
      imageSize: (s: typeof SCREEN) => s,
      next: async (input: { observation: Observation }) => {
        seen = input.observation;
        return { raw: { action }, usage: { input_tokens: 1, output_tokens: 1 } };
      },
    },
  } as unknown as AgentContext);
  return { outcome, seen };
}

async function observeOnce(h: Awaited<ReturnType<typeof setup>>): Promise<Observation> {
  const { seen } = await agent(h, DONE);
  assert.ok(seen);
  return seen;
}

describe('Session', () => {
  it('fails the run when a popup is already on a foreign origin', async () => {
    const h = await setup();
    const popup = fakePage().page;
    popup.address = 'http://evil.test/x';
    h.context.emit('page', popup);
    assert.equal(h.session.violation, 'Navigated outside allowed_origins: http://evil.test');
  });

  it('ignores a popup that closes itself while loading, but not one that breaks the invariant', async () => {
    const h = await setup();
    const popup = fakePage({ waitForLoadState: () => Promise.reject(new Error('Target closed')) }).page;
    popup.closed = true;
    h.context.emit('page', popup);
    await tick();
    assert.equal(h.session.violation, null);
    assert.equal(h.session.page as unknown, h.page);

    h.context.emit('page', fakePage({ evaluate: async () => ({ sx: 9 }) }).page);
    await tick();
    assert.match(h.session.violation ?? '', /invariant violated/);
  });

  it('forgets a dialog that is answered or whose page closes', async () => {
    const h = await setup();
    openDialog(h.page);
    await h.session.takeDialog().accept();
    assert.equal(h.session.dialog, null);
    assert.throws(() => h.session.takeDialog(), /No dialog is open/);
    openDialog(h.page);
    h.page.emit('close');
    assert.equal(h.session.dialog, null);
    assert.equal(await h.session.guard(async () => 1, { ms: 1000 }), 1);
  });

  it('guard() rejects on a dialog, on the time limit and on the signal', async () => {
    const h = await setup();
    await assert.rejects(h.session.guard(never, { ms: 10 }), /did not respond/);
    await assert.rejects(h.session.guard(never, { ms: 1000, signal: AbortSignal.abort(new Error('stop')) }), /stop/);
    const blocked = h.session.guard(never, { ms: 1000 });
    openDialog(h.page);
    await assert.rejects(blocked, DialogOpened);
    let ran = false;
    const late = h.session.guard(
      async () => {
        ran = true;
      },
      { ms: 1000 },
    );
    await assert.rejects(late, DialogOpened);
    assert.equal(ran, false);
  });
});

describe('InteractionEngine and dialogs', () => {
  it('counts a click or key press that opens a dialog as delivered', async () => {
    const h = await setup();
    const blocks = () => {
      openDialog(h.page);
      return never();
    };
    h.el.click = blocks;
    await h.engine.click('s1', 'l', 'e1');
    await h.engine.respondToDialog('s2', 'l', true);
    h.page.keyboard.press = blocks;
    await h.engine.press('s3', 'l', 'Enter');
    assert.deepEqual(
      h.ends().map((e) => [e.step_id, e.status]),
      [
        ['s1', 'PASSED'],
        ['s2', 'PASSED'],
        ['s3', 'PASSED'],
      ],
    );
  });

  it('fails an action whose input was not delivered, and never delivers it later', async () => {
    const h = await setup();
    let clicks = 0;
    h.el.click = async () => {
      clicks++;
    };
    let release = () => {};
    h.el.scrollIntoViewIfNeeded = () => new Promise<void>((r) => (release = r));
    const click = h.engine.click('s1', 'l', 'e1');
    openDialog(h.page);
    await assert.rejects(click, DialogOpened);
    await h.engine.respondToDialog('s2', 'l', false);
    release();
    await tick(5);
    assert.equal(clicks, 0);
    assert.deepEqual(
      h.log.events.filter((e) => e.type === 'ACTION_TARGET'),
      [],
    );
  });

  it('stops typing for good when a dialog interrupts it', async () => {
    const h = await setup();
    let typed = '';
    h.page.keyboard.type = async (c) => {
      typed += c;
      if (typed === 'abc') openDialog(h.page);
    };
    await assert.rejects(h.engine.type('s1', 'l', 'e1', 'abcdef', 'replace'), DialogOpened);
    await h.engine.respondToDialog('s2', 'l', true);
    await tick(5);
    assert.equal(typed, 'abc');
  });

  it('types the longest allowed text in well under the action limit', async () => {
    const h = await setup();
    let total = 0;
    h.page.keyboard.type = async (_c, { delay }) => {
      total += delay;
    };
    await h.engine.type('s1', 'l', 'e1', 'a'.repeat(2000), 'replace');
    assert.ok(total <= 15_001, String(total));
    total = 0;
    await h.engine.type('s2', 'l', 'e1', 'short', 'append');
    assert.equal(total, 200);
  });
});

describe('interruption by the abort signal', () => {
  const click = { kind: 'click', label: 'l', plan_step: null, ref: 'e1' };
  const starts = (h: Awaited<ReturnType<typeof setup>>) => h.log.events.filter((e) => e.type === 'ACTION_START').length;

  it('closes a hung action once, with the reason, and the loop reports why it ended', async () => {
    for (const [reason, field] of [
      [new RunCancelled(), 'cancelled'],
      [new BudgetExceeded('timeout_s exceeded'), 'budgetExceeded'],
    ] as const) {
      const h = await setup(
        {},
        abortAfter(30, () => reason),
      );
      let release = () => {};
      h.el.click = () => new Promise<void>((r) => (release = r));
      const { outcome } = await agent(h, click);
      release();
      await tick(5);
      assert.equal(outcome[field], true);
      assert.equal(outcome.steps, 1);
      assert.equal(starts(h), 1);
      assert.deepEqual(
        h.ends().map((e) => [e.step_id, e.status, e.error]),
        [['s0001', 'FAILED', reason.message]],
      );
    }
  });

  it('interrupts actions that do not use the page, and sends no more input', async () => {
    const ctl = new AbortController();
    const h = await setup({}, ctl.signal);
    let typed = '';
    h.page.keyboard.type = async (c) => {
      typed += c;
      if (typed === 'ab') ctl.abort(new RunCancelled());
    };
    await assert.rejects(h.engine.type('s1', 'l', 'e1', 'abcd', 'replace'), RunCancelled);
    await tick(5);
    assert.equal(typed, 'ab');

    const late = await setup(
      {},
      abortAfter(20, () => new RunCancelled()),
    );
    await assert.rejects(late.engine.assertUrl('s1', 'l', 'never'), RunCancelled);
    await assert.rejects(late.engine.press('s2', 'l', 'Enter'), RunCancelled); // already aborted: still a pair
    assert.equal(starts(late), 2);
    assert.equal(late.ends().length, 2);
  });

  it('ends an observation of a hung page', async () => {
    const h = await setup(
      { screenshot: never },
      abortAfter(20, () => new RunCancelled()),
    );
    const { outcome, seen } = await agent(h, DONE);
    assert.equal(outcome.cancelled, true);
    assert.equal(seen, undefined);
  });
});

describe('assertions wait for the page', () => {
  it('assert_text and assert_url pass once the page catches up', async () => {
    const h = await setup();
    let reads = 0;
    Object.assign(h.el, { innerText: async () => (++reads < 3 ? 'Saving' : 'Saved') });
    await h.engine.assertText('s1', 'l', 'status', 'st', 'Saved');
    setTimeout(() => {
      h.page.address = `${ORIGIN}/done`;
    }, 50);
    await h.engine.assertUrl('s2', 'l', '/done$');
  });

  it('assert_text fails with AssertionFailure when the text never comes', async () => {
    const h = await setup();
    Object.assign(h.el, { innerText: async () => 'Saving' });
    await assert.rejects(h.engine.assertText('s1', 'l', 'status', 'st', 'Saved', 20), AssertionFailure);
  });

  it('checkExpectation polls, and is false for a blocked page, a timeout or a bad pattern', async () => {
    const h = await setup();
    const visible = { kind: 'visible', role: 'button', name: 'b' } as const;
    assert.equal((await checkExpectation(h.session, visible)).passed, true);
    let reads = 0;
    Object.assign(h.el, { innerText: async () => (++reads < 2 ? '' : 'ok') });
    assert.equal((await checkExpectation(h.session, { kind: 'text', role: 'status', name: 's', contains: 'ok' })).passed, true);
    assert.equal((await checkExpectation(h.session, { kind: 'url', matches: '^http://app' })).passed, true);
    assert.equal((await checkExpectation(h.session, { kind: 'url', matches: 'nope' }, { timeoutMs: 10 })).passed, false);
    assert.equal((await checkExpectation(h.session, { kind: 'url', matches: '(' })).passed, false);
    h.el.waitFor = async () => {
      throw new errors.TimeoutError('slow');
    };
    assert.equal((await checkExpectation(h.session, visible)).passed, false);
    h.el.waitFor = () => Promise.reject(new Error('strict mode violation')); // ambiguous name
    assert.equal((await checkExpectation(h.session, visible)).passed, false);
    h.el.waitFor = never;
    await assert.rejects(checkExpectation(h.session, visible, { signal: abortAfter(5, () => new RunCancelled()) }), RunCancelled);
    openDialog(h.page);
    assert.equal((await checkExpectation(h.session, visible)).passed, false);
  });

  it('checkExpectation names the check and what was there instead, and leaks no secret', async () => {
    const h = await setup();
    fs.writeFileSync(path.join(h.dir, 'MAIL'), 'a.b+c@x.test');
    loadSecrets(['MAIL'], h.dir);
    try {
      Object.assign(h.el, { innerText: async () => `Hello\n${'x'.repeat(195)} a.b+c@x.test` });
      const text = await checkExpectation(h.session, { kind: 'text', role: 'status', name: 's', contains: 'Saved' }, { timeoutMs: 10 });
      assert.equal(text.check, 'status "s" contains "Saved"');
      assert.match(text.error ?? '', /^it says "Hello xxx/);
      const url = await checkExpectation(h.session, { kind: 'url', matches: 'u={{secret:MAIL}}$' }, { timeoutMs: 10 });
      assert.deepEqual(url, {
        check: 'URL matches u={{secret:MAIL}}$',
        passed: false,
        error: `it is ${h.page.address}`,
      });
      assert.ok(!text.error?.includes('a.b'), text.error ?? '');
    } finally {
      _resetSecrets();
    }
  });

  it('checkExpectation interrupts a catastrophic pattern', async () => {
    const h = await setup();
    h.page.address = `${ORIGIN}/${'a'.repeat(40)}!`;
    const t0 = Date.now();
    assert.equal((await checkExpectation(h.session, { kind: 'url', matches: '/(a+)+$' })).passed, false);
    assert.ok(Date.now() - t0 < 3_000);
  });

  it('checkExpectation compares placeholders with the real values', async () => {
    const h = await setup();
    fs.writeFileSync(path.join(h.dir, 'MAIL'), 'a b+c@x.test');
    loadSecrets(['MAIL'], h.dir);
    try {
      const text = { kind: 'text', role: 'status', name: 's', contains: 'Hi {{secret:MAIL}}' } as const;
      Object.assign(h.el, { innerText: async () => 'Hi a b+c@x.test' });
      assert.equal((await checkExpectation(h.session, text)).passed, true);
      const url = { kind: 'url', matches: 'user={{secret:MAIL}}$' } as const;
      for (const [query, ok] of [
        ['a b+c@x.test', true],
        ['a%20b%2Bc%40x.test', true],
        ['a+b%2Bc%40x.test', true], // form-encoded
        ['a bbc@x.test', false], // the value is text, not a pattern
      ] as const) {
        h.page.address = `${ORIGIN}/?user=${query}`;
        assert.equal((await checkExpectation(h.session, url, { timeoutMs: 10 })).passed, ok, query);
      }
    } finally {
      _resetSecrets();
    }
  });
});

describe('observe', () => {
  it('reports a dialog that opens while the screenshot is taken', async () => {
    const h = await setup();
    h.page.screenshot = () => {
      openDialog(h.page, 'alert');
      return never();
    };
    const obs = await observeOnce(h);
    assert.deepEqual(obs.dialog, { type: 'alert', message: 'Sure?', default_value: '' });
    assert.equal(obs.screenshot, undefined);
  });

  it('starts over on the remaining page when a popup closes underneath it', async () => {
    const h = await setup();
    const popup = fakePage().page;
    popup.address = `${ORIGIN}/popup`;
    popup.siblings = [h.page];
    h.context.emit('page', popup);
    await tick();
    assert.equal(h.session.page as unknown, popup);
    popup.screenshot = async () => {
      popup.emit('close');
      throw new Error('Target page has been closed');
    };
    const obs = await observeOnce(h);
    assert.equal(obs.url, `${ORIGIN}/`);
    assert.ok(obs.screenshot);
  });

  it('hides password values, and drops the snapshot when they cannot be read', async () => {
    const h = await setup();
    h.page.ariaSnapshot = async () => '- textbox "pw" [ref=e1]: half-typ';
    h.page.passwords = ['half-typ'];
    assert.equal((await observeOnce(h)).aria_snapshot, '- textbox "pw" [ref=e1]: "[password hidden]"');

    const broken = await setup();
    broken.page.ariaSnapshot = async () => '- textbox "pw" [ref=e1]: half-typ';
    broken.frame.locator = () => ({ evaluateAll: () => Promise.reject(new Error('no')) });
    assert.equal((await observeOnce(broken)).aria_snapshot, undefined);
  });
});
