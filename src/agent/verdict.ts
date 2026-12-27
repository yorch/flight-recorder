import type { RunStatus, Status } from '../events.ts';
import type { ExpectResult } from '../report/types.ts';
import type { AssertionRecord } from './contract.ts';
import type { Evaluation, Plan } from './plan.ts';

/** The status, and why in the harness's own words. Only a PASSED run is described by the agent. */
export interface Verdict {
  status: RunStatus;
  reason: string;
}

export interface VerdictInput {
  claimed: Status;
  /** Why the agent loop ended: the agent's text, or the harness's when it stopped the agent. */
  summary: string;
  /** The agent finished by itself, so `summary` is its own claim. */
  agentFinished: boolean;
  /** An assertion action ran and was false; `summary` names it. */
  assertionFailed: boolean;
  /** null = spec.expect absent. */
  expectResults: ExpectResult[] | null;
  budgetExceeded: boolean;
}

const QUOTE_MAX = 300;
const sentence = (s: string): string => (/[.!?…)"”]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);
const quote = (s: string): string => (s.length > QUOTE_MAX ? `${s.slice(0, QUOTE_MAX)}…` : s);

/** Reasons that fail a run with or without a plan. */
function failures(i: VerdictInput): string[] {
  const out: string[] = [];
  if (i.assertionFailed) out.push(`A check failed: ${i.summary}`);
  else if (i.claimed === 'FAILED') out.push(i.agentFinished ? `The agent reported failure: ${i.summary}` : i.summary);
  for (const e of i.expectResults ?? []) if (!e.passed) out.push(`Expectation not met: ${e.check}${e.error ? ` (${e.error})` : ''}`);
  return out;
}

const verdict = (status: RunStatus, reasons: string[]): Verdict => ({ status, reason: reasons.map(sentence).join(' ') });

/** §6.4 verdict table. Budget overruns are FAILED; a harness error never gets here, it is ERROR (§6.6). */
export function computeVerdict(i: VerdictInput): Verdict {
  if (i.budgetExceeded) return verdict('FAILED', [i.summary]);
  const failed = failures(i);
  if (failed.length) return verdict('FAILED', failed);
  if (i.expectResults === null)
    return verdict('UNVERIFIED', ['The agent reported success, but the test has no expected result (`expect`) to confirm it']);
  return { status: 'PASSED', reason: i.summary };
}

/** §6.6 exit code: 0 passed, 1 failed, 2 error (setup, harness or post-processing), 3 unverified, 4 cancelled. */
export function exitCode(status: RunStatus): 0 | 1 | 2 | 3 | 4 {
  return ({ PASSED: 0, FAILED: 1, ERROR: 2, UNVERIFIED: 3, CANCELLED: 4 } as const)[status];
}

/** Deterministic evidence only: assert_visual is the acting agent's own opinion (§6.4). */
export const provesCriterion = (a: Pick<AssertionRecord, 'passed' | 'kind'>): boolean => a.passed && a.kind !== 'visual';

export interface PlanVerdictInput extends Omit<VerdictInput, 'assertionFailed'> {
  /** Every harness-executed assertion action (assert_* kinds), with its criterion claim. */
  assertions: Pick<AssertionRecord, 'criterion' | 'passed' | 'kind'>[];
  /** Every step_done action the agent emitted. */
  stepDones: { plan_step: string; status: Status }[];
  plan: Plan;
  evaluation: Evaluation;
}

/**
 * §15.5 verdict table for runs with a plan. A criterion is verified iff at least one
 * deterministic assertion naming it PASSED *and* every evaluator entry for it is MET —
 * the evaluator can only downgrade.
 */
export function computePlanVerdict(i: PlanVerdictInput): Verdict {
  if (i.budgetExceeded) return verdict('FAILED', [i.summary]);
  const failed = failures({ ...i, assertionFailed: i.assertions.some((a) => !a.passed) });
  for (const d of i.stepDones) if (d.status === 'FAILED') failed.push(`The agent could not complete plan step ${d.plan_step}`);
  for (const c of i.evaluation.criteria)
    if (c.status === 'NOT_MET') failed.push(`The evaluator judged criterion ${c.id} not met${c.evidence ? `: ${quote(c.evidence)}` : ''}`);
  for (const iss of i.evaluation.issues) if (iss.severity === 'high') failed.push(`High-severity issue: ${quote(iss.title)}`);
  if (failed.length) return verdict('FAILED', failed);

  const open: string[] = [];
  for (const c of i.plan.criteria) {
    const judged = i.evaluation.criteria.filter((e) => e.id === c.id);
    const name = `Criterion ${c.id} (${quote(c.description)})`;
    if (!i.assertions.some((a) => a.criterion === c.id && provesCriterion(a))) open.push(`${name} has no passing check that proves it`);
    else if (judged.length === 0) open.push(`${name} was not judged by the evaluator`);
    else if (judged.some((e) => e.status !== 'MET')) open.push(`${name} is unclear to the evaluator`);
  }
  for (const s of i.plan.steps)
    if (!i.stepDones.some((d) => d.plan_step === s.id && d.status === 'PASSED')) open.push(`The agent never closed plan step ${s.id}`);
  return open.length ? verdict('UNVERIFIED', open) : { status: 'PASSED', reason: i.summary };
}
