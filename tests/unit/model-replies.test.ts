import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Budget } from '../../src/agent/budget.ts';
import type { AssertionRecord } from '../../src/agent/contract.ts';
import { assertionLogText, evaluatorShots, runPlanner, stepLogText } from '../../src/agent/planner.ts';
import { AnthropicClient } from '../../src/agent/providers/anthropic.ts';
import { MalformedReply, ModelRefusal } from '../../src/agent/providers/client.ts';
import { OpenAIClient } from '../../src/agent/providers/openai.ts';
import type { TimelineEvent } from '../../src/events.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replies-'));
fs.writeFileSync(path.join(dir, 'ANTHROPIC_API_KEY'), 'k');
fs.writeFileSync(path.join(dir, 'OPENAI_API_KEY'), 'k');
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const queue = (bodies: unknown[]) => (async () => new Response(JSON.stringify(bodies.shift()), { status: 200 })) as unknown as typeof fetch;
const anthropic = (...bodies: unknown[]) => new AnthropicClient({ model: 'claude-opus-5', secretsDir: dir, fetchFn: queue(bodies) });
const openai = (...bodies: unknown[]) => new OpenAIClient({ model: 'gpt', secretsDir: dir, fetchFn: queue(bodies) });
const usage = { input_tokens: 10, output_tokens: 5 };
const say = (text: string, stop_reason = 'end_turn') => ({ content: [{ type: 'text', text }], stop_reason, usage });
const spec = { name: 't', start_url: 'http://x/', goal: 'g', allowed_origins: ['http://x'] };
const turn = { spec, observation: { step_id: 's1', url: '', title: '' }, history: [], schema: {} };
const plan = { title: 't', steps: [{ id: 'p1', intent: 'i', expected: 'e' }], criteria: [{ id: 'c1', description: 'd' }] };

describe('unusable model replies', () => {
  it('a cut-off or non-JSON agent turn becomes an invalid action, with its tokens', async () => {
    for (const client of [
      anthropic(say('{"action":', 'max_tokens')),
      anthropic(say('sorry')),
      openai({ status: 'incomplete', output_text: '{"action":', usage }),
    ]) {
      const r = await client.next(turn);
      assert.equal(r.raw, null);
      assert.ok(r.error);
      assert.deepEqual(r.usage, usage);
    }
  });
  it('the planner asks once more, charging every attempt to the budget', async () => {
    const budget = new Budget({});
    const model = anthropic(say('{"title":', 'max_tokens'), say(JSON.stringify(plan)));
    assert.deepEqual(await runPlanner(model, spec, { budget }), plan);
    assert.deepEqual(budget.usage, { input: 20, output: 10 });
    const dup = say(JSON.stringify({ ...plan, steps: [plan.steps[0], plan.steps[0]] }));
    assert.deepEqual(await runPlanner(anthropic(dup, say(JSON.stringify(plan))), spec), plan);
  });
  it('gives up after the second unusable reply', async () => {
    await assert.rejects(runPlanner(anthropic(say('x'), say('y'), say(JSON.stringify(plan))), spec), MalformedReply);
  });
  it('a refusal reaches the user as such and is not retried', async () => {
    const refusal = { content: [{ type: 'text', text: 'I cannot plan that' }], stop_reason: 'refusal', usage };
    const budget = new Budget({});
    await assert.rejects(runPlanner(anthropic(refusal, say(JSON.stringify(plan))), spec, { budget }), (err: Error) => {
      assert.ok(err instanceof ModelRefusal);
      assert.match(err.message, /I cannot plan that/);
      return true;
    });
    assert.equal(budget.totalTokens, 15);
    const done = (await anthropic(refusal).next(turn)).raw as { action: { kind: string; status: string } };
    assert.deepEqual([done.action.kind, done.action.status], ['done', 'FAILED']);
  });
});

describe('evaluator inputs (§15.4)', () => {
  const a = (n: number, criterion: string | null, kind: AssertionRecord['kind'] = 'visible'): AssertionRecord => ({
    step_id: `s${String(n).padStart(4, '0')}`,
    label: `L${n}`,
    criterion,
    passed: true,
    kind,
  });
  it('prefers assertion evidence, then the latest steps, in run order', () => {
    const shots = new Map(Array.from({ length: 12 }, (_, i) => [`p${i + 1}`, `screenshots/s00${String(i + 10)}.png`]));
    const picked = evaluatorShots([a(3, 'c1'), a(4, null), a(5, 'c2', 'visual')], shots, 4);
    assert.deepEqual(
      picked,
      ['s0003', 's0019', 's0020', 's0021'].map((s) => `screenshots/${s}.png`),
    );
  });
  it('logs actions with their results and marks visual opinions', () => {
    const at = { seq: 0, t_ms: 0 };
    const events: TimelineEvent[] = [
      { ...at, type: 'ACTION_START', step_id: 's1', label: 'Go', action: 'click', mode: 'ELEMENT', plan_step: 'p1' },
      { ...at, type: 'ACTION_END', step_id: 's1', status: 'FAILED', error: 'boom' },
      { ...at, type: 'ACTION_START', step_id: 's2', label: 'Hang', action: 'click', mode: 'ELEMENT' },
    ];
    assert.equal(stepLogText(events), 's1 p1 "Go" -> FAILED (boom)\ns2 - "Hang" -> open');
    assert.match(
      assertionLogText([a(1, 'c1'), a(2, null, 'visual')]),
      /criterion=c1 -> PASSED\n.*criterion=null -> PASSED \(agent opinion/,
    );
  });
});
