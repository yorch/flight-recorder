import * as z from 'zod';
import type { TestSpec } from '../config.ts';
import type { TimelineEvent } from '../events.ts';
import { redact } from '../secrets.ts';
import { toWireSchema } from './actions.ts';
import type { Budget } from './budget.ts';
import type { AssertionRecord, CallOptions, ModelClient, ModelReply, StructuredInput } from './contract.ts';
import { type Evaluation, EvaluationSchema, evaluationJsonSchema, type Plan, parsePlan, planJsonSchema } from './plan.ts';
import { EVALUATOR_SYSTEM_PROMPT, PLANNER_SYSTEM_PROMPT } from './plan-prompts.ts';
import { ModelOutputError, ModelRefusal } from './providers/client.ts';
import { provesCriterion } from './verdict.ts';

export interface StructuredOptions extends CallOptions {
  /** Every attempt's tokens are charged here, including replies that could not be used. */
  budget?: Budget;
}

/**
 * One planner/evaluator call. The provider's schema cannot express every limit and replies can be
 * cut off, so an unusable reply is asked for once more before it counts as an error.
 */
async function structuredCall<T>(
  model: ModelClient,
  input: StructuredInput,
  parse: (raw: unknown) => T,
  opts: StructuredOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let reply: ModelReply;
    try {
      reply = await model.structured(input, { signal: opts.signal });
    } catch (err) {
      if (!(err instanceof ModelOutputError)) throw err;
      opts.budget?.addTokens(err.usage);
      if (err instanceof ModelRefusal || attempt === 2) throw err;
      continue;
    }
    opts.budget?.addTokens(reply.usage);
    try {
      return parse(reply.raw);
    } catch (err) {
      if (attempt === 2)
        throw new Error(`the model's reply is invalid: ${err instanceof z.ZodError ? z.prettifyError(err) : (err as Error).message}`);
    }
  }
}

/** §15.2 planner user turn: instructions + inputs only — no page content reaches the planner. */
export function plannerUserText(spec: TestSpec): string {
  const secrets = Object.keys(spec.secrets ?? {});
  return [
    `Instructions: ${spec.goal}`,
    `Start URL: ${spec.start_url}`,
    `Available files: ${spec.assets?.length ? spec.assets.join(', ') : 'none'}`,
    `Available secrets: ${secrets.length ? secrets.map((n) => `{{secret:${n}}}`).join(', ') : 'none'}`,
  ].join('\n');
}

export function runPlanner(model: ModelClient, spec: TestSpec, opts: StructuredOptions = {}): Promise<Plan | null> {
  const input = {
    system: PLANNER_SYSTEM_PROMPT,
    parts: [{ type: 'text' as const, text: plannerUserText(spec) }],
    schema: toWireSchema(planJsonSchema) as object,
    name: 'agent_plan',
  };
  // null: the provider signalled "no plan" (legacy stub scripts)
  return structuredCall(model, input, (raw) => (raw === null ? null : parsePlan(raw)), opts);
}

/** Compact action log for the evaluator: step id, plan step, label, result, error (§15.4). */
export function stepLogText(events: readonly TimelineEvent[]): string {
  const ends = new Map(events.flatMap((e) => (e.type === 'ACTION_END' ? [[e.step_id, e] as const] : [])));
  return events
    .flatMap((e) => {
      if (e.type !== 'ACTION_START') return [];
      const end = ends.get(e.step_id);
      return `${e.step_id} ${e.plan_step ?? '-'} "${e.label}" -> ${end?.status ?? 'open'}${end?.error ? ` (${end.error})` : ''}`;
    })
    .join('\n');
}

export const assertionLogText = (assertions: readonly AssertionRecord[]): string =>
  assertions
    .map((a) => {
      const kind = a.kind === 'visual' ? ' (agent opinion, not proof)' : '';
      return `${a.step_id} "${a.label}" criterion=${a.criterion ?? 'null'} -> ${a.passed ? 'PASSED' : 'FAILED'}${kind}`;
    })
    .join('\n');

/**
 * Up to `max` screenshots for the evaluator (§15.4), in run order: those behind the assertions that
 * prove a criterion first, then the last observation of the latest plan steps.
 */
export function evaluatorShots(assertions: readonly AssertionRecord[], stepShots: ReadonlyMap<string, string>, max: number): string[] {
  const evidence = new Map(
    assertions.filter((a) => a.criterion && provesCriterion(a)).map((a) => [a.criterion, `screenshots/${a.step_id}.png`]),
  );
  const latestFirst = (paths: Iterable<string>) => [...paths].sort().reverse();
  const picked = new Set([...latestFirst(evidence.values()), ...latestFirst(stepShots.values())]);
  return [...picked].slice(0, max).sort();
}

export interface EvaluatorInputs {
  spec: TestSpec;
  plan: Plan;
  stepLog: string; // compact text: per action — label, plan step, result, error
  assertions: string; // per assertion — outcome + criterion
  summary: string;
  screenshots: { name: string; png: Buffer }[]; // <=8, already resized
}

/** §15.4 evaluator user turn: labelled sections; screenshots are separate image parts. */
export function evaluatorUserText(input: EvaluatorInputs): string {
  const { spec, plan } = input;
  return [
    `Instructions: ${spec.goal}`,
    `Start URL: ${spec.start_url}`,
    `Plan: ${plan.title}`,
    'Plan steps:',
    ...plan.steps.map((s) => `- ${s.id} ${s.intent} (expected: ${s.expected})`),
    'Criteria:',
    ...plan.criteria.map((c) => `- ${c.id} ${c.description}`),
    'Step log:',
    input.stepLog || '(no actions recorded)',
    'Assertions:',
    input.assertions || '(none)',
    `Agent summary: ${input.summary}`,
    `Screenshots: ${input.screenshots.length ? input.screenshots.map((s) => s.name).join(', ') : 'none'}`,
  ].join('\n');
}

export function runEvaluator(model: ModelClient, input: EvaluatorInputs, opts: StructuredOptions = {}): Promise<Evaluation> {
  const call = {
    system: EVALUATOR_SYSTEM_PROMPT,
    parts: [
      { type: 'text' as const, text: redact(evaluatorUserText(input)) },
      ...input.screenshots.slice(0, 8).map((s) => ({ type: 'image' as const, png: s.png })),
    ],
    schema: toWireSchema(evaluationJsonSchema) as object,
    name: 'agent_eval',
  };
  return structuredCall(model, call, (raw) => EvaluationSchema.parse(raw), opts);
}
