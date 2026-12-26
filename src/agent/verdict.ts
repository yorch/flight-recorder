import type { RunStatus, Status } from '../events.ts';
import type { AssertionRecord } from './contract.ts';
import type { Evaluation, Plan } from './plan.ts';

export interface VerdictInput {
  claimed: Status;
  assertionFailed: boolean;
  /** null = spec.expect absent; otherwise one boolean per expectation. */
  expectResults: boolean[] | null;
  harnessError: boolean;
  budgetExceeded: boolean;
}

/** §6.4 verdict table. Budget overruns and harness errors are FAILED. */
export function computeVerdict(i: VerdictInput): RunStatus {
  if (i.harnessError || i.budgetExceeded) return 'FAILED';
  if (i.claimed === 'FAILED' || i.assertionFailed) return 'FAILED';
  if (i.expectResults === null) return 'UNVERIFIED';
  return i.expectResults.every(Boolean) ? 'PASSED' : 'FAILED';
}

/** §6.6 exit code: 0 passed, 1 failed, 2 harness/post-processing error, 3 unverified, 4 cancelled. */
export function exitCode(status: RunStatus, harnessError: boolean): 0 | 1 | 2 | 3 | 4 {
  if (harnessError) return 2;
  return ({ PASSED: 0, FAILED: 1, UNVERIFIED: 3, CANCELLED: 4 } as const)[status];
}

/** Deterministic evidence only: assert_visual is the acting agent's own opinion (§6.4). */
export const provesCriterion = (a: Pick<AssertionRecord, 'passed' | 'kind'>): boolean => a.passed && a.kind !== 'visual';

export interface PlanVerdictInput {
  claimed: Status;
  harnessError: boolean;
  budgetExceeded: boolean;
  cancelled?: boolean;
  /** Every harness-executed assertion action (assert_* kinds), with its criterion claim. */
  assertions: Pick<AssertionRecord, 'criterion' | 'passed' | 'kind'>[];
  /** Every step_done action the agent emitted. */
  stepDones: { plan_step: string; status: Status }[];
  plan: Plan;
  evaluation: Evaluation;
  /** null = spec.expect absent; otherwise one boolean per expectation. */
  expectResults: boolean[] | null;
}

/**
 * §15.5 verdict table for runs with a plan. A criterion is verified iff at least one
 * deterministic assertion naming it PASSED *and* every evaluator entry for it is MET —
 * the evaluator can only downgrade.
 */
export function computePlanVerdict(i: PlanVerdictInput): RunStatus {
  if (i.cancelled) return 'CANCELLED';
  if (i.harnessError || i.budgetExceeded) return 'FAILED';
  if (i.assertions.some((a) => !a.passed)) return 'FAILED';
  if (i.stepDones.some((d) => d.status === 'FAILED')) return 'FAILED';
  if (i.claimed === 'FAILED') return 'FAILED';
  if (i.expectResults?.some((ok) => !ok)) return 'FAILED';
  if (i.evaluation.criteria.some((c) => c.status === 'NOT_MET')) return 'FAILED';
  if (i.evaluation.issues.some((iss) => iss.severity === 'high')) return 'FAILED';
  const verified = (id: string) => {
    const judged = i.evaluation.criteria.filter((c) => c.id === id);
    return (
      i.assertions.some((a) => a.criterion === id && provesCriterion(a)) && judged.length > 0 && judged.every((c) => c.status === 'MET')
    );
  };
  const stepsClosed = i.plan.steps.every((s) => i.stepDones.some((d) => d.plan_step === s.id && d.status === 'PASSED'));
  const criteriaVerified = i.plan.criteria.every((c) => verified(c.id));
  return stepsClosed && criteriaVerified ? 'PASSED' : 'UNVERIFIED';
}
