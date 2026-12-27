import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Budget } from '../../src/agent/budget.ts';
import type { ModelReply, NextInput } from '../../src/agent/contract.ts';
import { type AgentContext, runAgent } from '../../src/agent/loop.ts';
import type { Plan } from '../../src/agent/plan.ts';
import { EventLog } from '../../src/events.ts';
import { AssertionFailure } from '../../src/interaction.ts';
import { _resetSecrets, loadSecrets } from '../../src/secrets.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-'));
fs.writeFileSync(path.join(root, 'PIN'), '960');
afterAll(() => {
  _resetSecrets();
  fs.rmSync(root, { recursive: true, force: true });
});

const plan: Plan = {
  title: 't',
  steps: [{ id: 'p1', intent: 'i', expected: 'e' }],
  criteria: [{ id: 'c1', description: 'd' }],
};
const base = { label: 'L', plan_step: 'p1' };
const visual = { kind: 'assert_visual', ...base, criterion: 'c1', verdict: 'PASSED', reasoning: 'looks fine' };
const visible = { kind: 'assert_visible', ...base, criterion: 'c1', role: 'heading', name: 'Pin {{secret:PIN}}' };
const done = { kind: 'done', status: 'PASSED', summary: 'ok' };
let n = 0;

/** runAgent with a scripted model and a fake engine. An open dialog keeps observe() off the page. */
async function run(
  actions: unknown[],
  over: Partial<AgentContext> = {},
  engine: Record<string, unknown> = {},
  reply: Partial<ModelReply> = {},
) {
  loadSecrets(['PIN'], root);
  const runDir = path.join(root, `r${n++}`);
  fs.mkdirSync(runDir);
  const log = new EventLog(path.join(runDir, 'events.jsonl'));
  const seen: NextInput[] = [];
  const dialog = { type: () => 'alert', message: () => 'pin is 960', defaultValue: () => '' };
  const ctx: AgentContext = {
    engine: {
      assertVisible: async () => {},
      recordVerdict: async () => {},
      stepDone: async () => {},
      clickAt: async () => {},
      ...engine,
    } as never,
    session: { dialog, violation: null, page: { url: () => 'http://x/?p=960', title: async () => 'T960', frames: () => [] } } as never,
    log,
    model: {
      id: 'fake',
      imageSize: (s) => s,
      structured: async () => assert.fail('unused'),
      next: async (input) => {
        seen.push(structuredClone(input));
        return {
          raw: { action: actions.length > 1 ? actions.shift() : actions[0] },
          usage: { input_tokens: 1, output_tokens: 1 },
          ...reply,
        };
      },
    },
    spec: { name: 't', start_url: 'http://x/', goal: 'g', allowed_origins: ['http://x'], max_steps: 8 },
    budget: new Budget({}),
    signal: new AbortController().signal,
    screen: { width: 1920, height: 1080 },
    runDir,
    plan,
    assertions: [],
    stepDones: [],
    stepNotes: {},
    stepShots: new Map(),
    ...over,
  };
  const outcome = await runAgent(ctx);
  await log.close();
  const transcript = fs.readFileSync(path.join(runDir, 'agent', 'transcript.jsonl'), 'utf8');
  return { outcome, ctx, seen, transcript, log };
}

describe('runAgent', () => {
  it('nudges while only assert_visual backs a criterion', async () => {
    const { ctx, seen } = await run([visual, done, visible, done]);
    assert.equal(seen.length, 4);
    assert.match(seen[2].history.at(-1)?.error ?? '', /c1/);
    assert.deepEqual(
      ctx.assertions.map((a) => [a.kind, a.passed]),
      [
        ['visual', true],
        ['visible', true],
      ],
    );
  });

  it('an assertion that could not run is retried; one that failed ends the run', async () => {
    let calls = 0;
    const flaky = async () => {
      if (++calls === 1) throw new Error('strict mode violation');
    };
    const ok = await run([visible, visible, done], {}, { assertVisible: flaky });
    assert.equal(ok.outcome.claimed, 'PASSED');
    assert.deepEqual(
      ok.ctx.assertions.map((a) => a.passed),
      [true],
    );
    const failing = async () => {
      throw new AssertionFailure('Expected "960"');
    };
    const bad = await run([visible], {}, { assertVisible: failing });
    assert.equal(bad.outcome.assertionFailed, true);
    assert.equal(bad.ctx.assertions[0].passed, false);
    assert.ok(!bad.outcome.summary.includes('960'));
  });

  it('shows the model only redacted page text and compares with the real value', async () => {
    let name = '';
    const { seen, transcript } = await run(
      [visible, { kind: 'click_at', ...base, x: 960, y: 1 }, done],
      {},
      {
        assertVisible: async (_s: string, _l: string, _r: string, nm: string) => {
          name = nm;
        },
      },
    );
    assert.ok(!JSON.stringify(seen.map((s) => s.observation)).includes('960'));
    assert.equal(name, 'Pin 960');
    const lines = transcript
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(lines[1].raw.action.x, 960); // numbers survive
    assert.equal(lines[0].observation.dialog.message, 'pin is {{secret:PIN}}');
  });

  it('refuses to type a literal secret', async () => {
    let typed = false;
    const type = async () => {
      typed = true;
    };
    const { seen } = await run([{ kind: 'type', ...base, ref: 'e1', text: 'x960', mode: 'replace' }, visible, done], {}, { type });
    assert.equal(typed, false);
    assert.match(seen[1].history[0].error ?? '', /use \{\{secret:PIN\}\}/);
  });

  it('keeps step_done notes for the report', async () => {
    const stepDone = { kind: 'step_done', ...base, status: 'FAILED', notes: 'button 960 missing' };
    const { ctx } = await run([stepDone, { ...done, status: 'FAILED' }]);
    assert.deepEqual(ctx.stepNotes, { p1: 'button {{secret:PIN}} missing' });
  });

  it('counts an unusable reply as an invalid action', async () => {
    const { outcome, seen } = await run([done], {}, {}, { raw: null, error: 'cut off' });
    assert.equal(outcome.summary, 'Gave up after 3 failed actions in a row. The last one was not a valid action: cut off');
    assert.match(seen[1].history[0].error ?? '', /cut off/);
  });

  it('says what the last failed action was and why, and marks its plan step', async () => {
    const click = async () => {
      throw new Error('locator.click: Timeout 960ms exceeded.\nCall log:\n  - waiting');
    };
    const planStatus = { p1: 'open' };
    const { outcome, ctx } = await run([{ kind: 'click', ...base, label: 'Click Save', ref: 'e1' }], { planStatus }, { click });
    assert.equal(
      outcome.summary,
      'Gave up after 3 failed actions in a row. The last one, "Click Save", failed: Timeout {{secret:PIN}}ms exceeded.',
    );
    assert.deepEqual([planStatus, ctx.stepNotes], [{ p1: 'FAILED' }, { p1: outcome.summary }]);
  });

  it('a failed check marks its plan step', async () => {
    const assertVisible = async () => {
      throw new AssertionFailure('Expected a heading');
    };
    const planStatus = { p1: 'open' };
    await run([visible], { planStatus }, { assertVisible });
    assert.equal(planStatus.p1, 'FAILED');
  });

  it('a done that crosses the token limit does not pass', async () => {
    const { outcome } = await run([visible, done], { budget: new Budget({ max_model_tokens: 3 }) });
    assert.equal(outcome.budgetExceeded, true);
    assert.match(outcome.summary, /max_model_tokens/);
  });
});
