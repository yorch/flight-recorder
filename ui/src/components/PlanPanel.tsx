import { useEffect, useMemo, useRef, useState } from 'react';
import { errorText, type Plan, type ReportStep } from '../lib/api.ts';
import { readDraft, writeDraft } from '../lib/draft.ts';
import { newRowId, planChanges, planProblems, renumber } from '../lib/planEdit.ts';
import { countOf } from '../lib/status.ts';
import { ConfirmDialog } from './Modal.tsx';
import { Banner, Panel } from './Panel.tsx';
import { Tag } from './StatusBadge.tsx';

interface Props {
  runId: string;
  plan: Plan | null;
  reportSteps?: ReportStep[];
  liveSteps?: { id: string; status: string }[]; // per-plan-step statuses while running
  currentStep?: string | null; // status.json plan_step while running
  /** The run is over: a step still marked running was cut off. */
  ended?: boolean;
  editable: boolean;
  onApprove: (plan: Plan) => Promise<void>;
  onReject: () => Promise<void>;
}

const NO_PLAN: Plan = { title: '', steps: [], criteria: [] };

/** §16.3 plan view: per-step status; editable while awaiting_approval. */
export function PlanPanel({ runId, plan, reportSteps, liveSteps, currentStep, ended, editable, onApprove, onReject }: Props) {
  const draftKey = `plan.${runId}`;
  const [draft, setDraft] = useState<Plan | null>(() => readDraft<Plan>(draftKey));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [confirmReject, setConfirmReject] = useState(false);
  const title = useRef<HTMLInputElement | null>(null);
  const addStep = useRef<HTMLButtonElement | null>(null);
  const addCriterion = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (editable) writeDraft(draftKey, draft);
  }, [draftKey, draft, editable]);

  // Outside the approval gate only the plan itself is shown, never a leftover draft.
  const base = (editable ? draft : null) ?? plan ?? NO_PLAN;
  const outcome = new Map((reportSteps ?? []).map((s) => [s.id, s]));
  const live = new Map((liveSteps ?? []).map((s) => [s.id, s.status]));
  const problems = useMemo(() => planProblems(renumber(base)), [base]);
  const changes = useMemo(() => (plan ? planChanges(plan, base) : []), [plan, base]);

  const updStep = (i: number, patch: Partial<Plan['steps'][number]>) =>
    setDraft({ ...base, steps: base.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const updCrit = (i: number, description: string) =>
    setDraft({ ...base, criteria: base.criteria.map((c, j) => (j === i ? { ...c, description } : c)) });

  const act = async (which: 'approve' | 'reject') => {
    setBusy(which);
    setError(null);
    try {
      if (which === 'approve') await onApprove(renumber(base));
      else await onReject();
      writeDraft(draftKey, null);
    } catch (err) {
      setError(errorText(err));
      setBusy(null);
    }
  };

  if (!plan) return editable ? <p className="empty">Loading the plan…</p> : null;

  return (
    <Panel
      title={editable ? 'Plan · awaiting approval' : 'Plan'}
      testId="plan-panel"
      className={editable ? 'plan-panel editing' : 'plan-panel'}
      meta={`${countOf(base.steps.length, 'steps')} · ${countOf(base.criteria.length, 'criteria')}`}
    >
      {editable ? (
        <div className="field plan-title-field">
          <label htmlFor="plan-title">Plan title</label>
          <input
            ref={title}
            id="plan-title"
            className="plan-title"
            value={base.title}
            onChange={(e) => setDraft({ ...base, title: e.target.value })}
          />
        </div>
      ) : (
        <p className="plan-name">{base.title}</p>
      )}
      {editable && (
        <p className="hint">
          Execution is paused. Edit the steps and success criteria, then approve to start the browser.
          {changes.length > 0 && (
            <>
              <strong className="changes"> {countOf(changes.length, 'changes')} to the agent’s plan.</strong>{' '}
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  setDraft(null);
                  title.current?.focus(); // this button is about to go
                }}
              >
                Reset to original
              </button>
            </>
          )}
        </p>
      )}
      {error && <Banner tone="bad">{error}</Banner>}
      <div className="table-wrap">
        <table className="plan">
          <thead>
            <tr>
              <th className="col-id">Step</th>
              <th>Intent</th>
              <th>Expected</th>
              {editable ? (
                <th className="col-id">
                  <span className="sr-only">Remove</span>
                </th>
              ) : (
                <th className="col-status">Status</th>
              )}
            </tr>
          </thead>
          <tbody>
            {base.steps.map((s, i) => {
              const n = `p${i + 1}`;
              const st = outcome.get(s.id)?.outcome ?? live.get(s.id) ?? (currentStep === s.id ? 'running' : 'open');
              const shown = ended && st === 'running' ? 'interrupted' : st;
              return (
                <tr key={s.id} className={currentStep === s.id ? 'current' : ''}>
                  <td className="mono">{n}</td>
                  <td data-label="Intent">
                    {editable ? (
                      <textarea
                        rows={3}
                        aria-label={`${n} intent`}
                        value={s.intent}
                        onChange={(e) => updStep(i, { intent: e.target.value })}
                      />
                    ) : (
                      s.intent
                    )}
                  </td>
                  <td data-label="Expected">
                    {editable ? (
                      <textarea
                        rows={3}
                        aria-label={`${n} expected`}
                        value={s.expected}
                        onChange={(e) => updStep(i, { expected: e.target.value })}
                      />
                    ) : (
                      s.expected
                    )}
                    {outcome.get(s.id)?.notes && <div className="cell-sub">{outcome.get(s.id)?.notes}</div>}
                  </td>
                  {editable ? (
                    <td>
                      <button
                        type="button"
                        className="btn ghost small"
                        aria-label={`remove ${n}`}
                        onClick={() => {
                          setDraft({ ...base, steps: base.steps.filter((_, j) => j !== i) });
                          addStep.current?.focus();
                        }}
                      >
                        Remove
                      </button>
                    </td>
                  ) : (
                    <td>
                      <Tag value={shown} />
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {editable && (
        <button
          type="button"
          className="btn ghost small add-row"
          ref={addStep}
          onClick={() => setDraft({ ...base, steps: [...base.steps, { id: newRowId(base.steps), intent: '', expected: '' }] })}
        >
          + Add step
        </button>
      )}
      <h3 className="sub-head">Success criteria</h3>
      <div className="table-wrap">
        <table className="plan">
          <tbody>
            {base.criteria.map((c, i) => (
              <tr key={c.id}>
                <td className="mono col-id">c{i + 1}</td>
                <td>
                  {editable ? (
                    <textarea
                      rows={2}
                      aria-label={`c${i + 1} description`}
                      value={c.description}
                      onChange={(e) => updCrit(i, e.target.value)}
                    />
                  ) : (
                    c.description
                  )}
                </td>
                {editable && (
                  <td className="col-id">
                    <button
                      type="button"
                      className="btn ghost small"
                      aria-label={`remove c${i + 1}`}
                      onClick={() => {
                        setDraft({ ...base, criteria: base.criteria.filter((_, j) => j !== i) });
                        addCriterion.current?.focus();
                      }}
                    >
                      Remove
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editable && (
        <>
          <button
            type="button"
            className="btn ghost small add-row"
            ref={addCriterion}
            onClick={() => setDraft({ ...base, criteria: [...base.criteria, { id: newRowId(base.criteria), description: '' }] })}
          >
            + Add criterion
          </button>
          {problems.length > 0 && <p className="hint warn">Before you can approve: {problems.join('; ')}.</p>}
          <div className="approval-bar">
            <button
              type="button"
              className="btn primary"
              disabled={busy !== null || problems.length > 0}
              onClick={() => void act('approve')}
            >
              {busy === 'approve' ? 'Approving…' : 'Approve plan'}
            </button>
            <button type="button" className="btn danger" disabled={busy !== null} onClick={() => setConfirmReject(true)}>
              {busy === 'reject' ? 'Rejecting…' : 'Reject plan'}
            </button>
          </div>
          <ConfirmDialog
            open={confirmReject}
            onClose={() => setConfirmReject(false)}
            onConfirm={() => void act('reject')}
            title="Reject this plan?"
            confirmLabel="Reject and end run"
            keepLabel="Keep reviewing"
          >
            The run ends as cancelled and the browser never starts. To change the plan instead, edit the steps and approve.
          </ConfirmDialog>
        </>
      )}
    </Panel>
  );
}
