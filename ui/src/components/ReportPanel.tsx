import { useMemo, useState } from 'react';
import type { Report, ReportCriterion, RunEnd, RunJson } from '../lib/api.ts';
import { artifactUrl, screenshotUrl } from '../lib/api.ts';
import { baseName, shotsFromRefs } from '../lib/gallery.ts';
import { countOf, EXIT_HELP, fmtDuration, toneOf } from '../lib/status.ts';
import { useTableState } from '../lib/useTableState.ts';
import { type Column, DataTable } from './DataTable.tsx';
import { Lightbox } from './Lightbox.tsx';
import { Panel } from './Panel.tsx';
import { Tag } from './StatusBadge.tsx';

/** The evaluator can say MET without any recorded check that proves it; such a criterion is not met (§15.5). */
const checkFailed = (c: ReportCriterion) => c.evaluator_status !== 'NOT_MET' && c.assertions.some((a) => !a.passed);
export const critStatus = (c: ReportCriterion): string =>
  checkFailed(c)
    ? 'NOT MET (a check failed)'
    : c.verified
      ? 'VERIFIED'
      : c.evaluator_status === 'MET'
        ? 'UNVERIFIED (evaluator: MET)'
        : c.evaluator_status;
const critTone = (c: ReportCriterion) =>
  toneOf(checkFailed(c) ? 'not_met' : c.verified ? 'verified' : c.evaluator_status === 'MET' ? 'unverified' : c.evaluator_status);

const SEVERITIES = ['high', 'medium', 'low'] as const;

/** Verdict counts for the hero readout. */
export function verdictStats(report: Report) {
  const crit = report.plan?.criteria ?? [];
  const met = crit.filter((c) => c.verified && !checkFailed(c)).length;
  const sev = Object.fromEntries(SEVERITIES.map((s) => [s, report.issues.filter((i) => i.severity === s).length])) as Record<
    (typeof SEVERITIES)[number],
    number
  >;
  const assertions = report.assertions.length;
  const assertionsPassed = report.assertions.filter((a) => a.passed).length;
  return { met, criteria: crit.length, sev, assertions, assertionsPassed };
}

/**
 * Verdict hero (§15.5): status, summary, criteria/issue/assertion counts and
 * conclusions. Every string is rendered through JSX, so it is escaped.
 */
export function VerdictPanel({ runId, report, run }: { runId: string; report: Report | null; run: RunJson | null }) {
  if (!report) {
    if (!run) return null;
    // Terminal run without a §15.6 report (cancelled early, legacy spec runs).
    return (
      <section className="verdict" data-tone={toneOf(run.status)}>
        <div className="verdict-status">
          <span className="verdict-word">{run.status}</span>
          {run.exit_code !== undefined && (
            <span className="mono" title={EXIT_HELP}>
              exit code {run.exit_code}
            </span>
          )}
        </div>
        <div className="verdict-body">
          <p className="verdict-summary">{run.summary ?? 'The run ended without a report.'}</p>
        </div>
      </section>
    );
  }
  const s = verdictStats(report);
  return (
    <section className="verdict" data-tone={toneOf(report.status)} data-testid="report-panel">
      <div className="verdict-status" data-testid="verdict">
        <span className="verdict-word">{report.status}</span>
        <p className="verdict-summary">{report.summary}</p>
        {report.agent_summary && report.agent_summary !== report.summary && (
          <p className="hint" data-testid="agent-claim">
            The agent's own summary: “{report.agent_summary}”
          </p>
        )}
      </div>
      <div className="verdict-body">
        {report.expectations && report.expectations.length > 0 && (
          <div className="conclusions" data-testid="expectations">
            <h3>Expected results</h3>
            <ul className="checks">
              {report.expectations.map((e) => (
                <li key={e.check}>
                  <Tag value={e.passed ? 'PASSED' : 'FAILED'} /> {e.check}
                  {e.error && <span className="hint"> — {e.error}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        <dl className="verdict-stats">
          <div data-tone={s.criteria && s.met === s.criteria ? 'ok' : s.criteria ? 'bad' : 'idle'}>
            <dt>Criteria met</dt>
            <dd>
              {s.met}/{s.criteria}
            </dd>
          </div>
          <div data-tone={s.assertions && s.assertionsPassed < s.assertions ? 'bad' : 'idle'}>
            <dt>Assertions</dt>
            <dd>
              {s.assertionsPassed}/{s.assertions}
            </dd>
          </div>
          <div data-tone={s.sev.high ? 'bad' : s.sev.medium ? 'warn' : 'idle'}>
            <dt>Issues high/med/low</dt>
            <dd>
              {s.sev.high}/{s.sev.medium}/{s.sev.low}
            </dd>
          </div>
          <div>
            <dt>Duration</dt>
            <dd>{fmtDuration(report.timing.started_at, report.timing.ended_at)}</dd>
          </div>
        </dl>
        {report.conclusions && (
          <div className="conclusions" data-testid="conclusions">
            <h3>Conclusions</h3>
            <p>{report.conclusions}</p>
          </div>
        )}
        <p className="verdict-links mono">
          <a href={artifactUrl(runId, 'report.html')} target="_blank" rel="noreferrer">
            report.html
          </a>
          <a href={artifactUrl(runId, 'report.md')} target="_blank" rel="noreferrer">
            report.md
          </a>
          <a href={artifactUrl(runId, 'report.json')} target="_blank" rel="noreferrer">
            report.json
          </a>
        </p>
      </div>
    </section>
  );
}

/** A run that ended with no run.json: say so, with whatever the runner knows about why. */
export function EndedPanel({ end }: { end: RunEnd }) {
  const cancelled = end.status.toLowerCase() === 'cancelled';
  return (
    <section className="verdict" data-tone={toneOf(end.status)} data-testid="ended-panel">
      <div className="verdict-status">
        <span className="verdict-word">{end.status}</span>
        {end.exit_code !== null && (
          <span className="mono" title={EXIT_HELP}>
            exit code {end.exit_code}
          </span>
        )}
      </div>
      <div className="verdict-body">
        <p className="verdict-summary">
          {cancelled
            ? 'This run was cancelled before it produced a result.'
            : 'This run ended without a result, so there is no verdict. It usually means the containers failed to start or the run crashed.'}
        </p>
        {end.error && <p className="cell-error wrap-any">{end.error}</p>}
        {end.log_tail && (
          <details open={!cancelled}>
            <summary>Last lines of the run log</summary>
            <pre className="log-tail">{end.log_tail}</pre>
          </details>
        )}
      </div>
    </section>
  );
}

/** Criteria table with evidence + issues list; evidence screenshots open in one navigable lightbox. */
export function CriteriaPanel({ runId, report }: { runId: string; report: Report | null }) {
  const [state, setState] = useTableState(null);
  const [index, setIndex] = useState<number | null>(null);

  const shots = useMemo(
    () =>
      report
        ? shotsFromRefs(runId, [
            ...(report.plan?.criteria ?? []).flatMap((c) => c.screenshots.map((ref) => ({ ref, group: `${c.id} — ${c.description}` }))),
            ...report.issues.flatMap((i) => (i.screenshot ? [{ ref: i.screenshot, group: `issue — ${i.title}` }] : [])),
          ])
        : [],
    [runId, report],
  );
  const openShot = (ref: string, el: HTMLElement) => {
    el.focus();
    const at = shots.findIndex((s) => s.src === screenshotUrl(runId, ref));
    setIndex(at < 0 ? null : at);
  };
  const shotLink = (ref: string) => (
    <button key={ref} type="button" className="link-btn mono" onClick={(e) => openShot(ref, e.currentTarget)}>
      {baseName(ref)}
    </button>
  );

  const columns: Column<ReportCriterion>[] = [
    { key: 'id', label: 'Id', value: (c) => c.id, className: 'mono nowrap' },
    { key: 'description', label: 'Criterion', value: (c) => c.description },
    {
      key: 'status',
      label: 'Status',
      value: critStatus,
      filter: 'select',
      render: (c) => <Tag value={critStatus(c)} tone={critTone(c)} />,
    },
    {
      key: 'evidence',
      label: 'Evidence',
      value: (c) => c.evidence,
      sortable: false,
      render: (c) => (
        <>
          {c.evidence}
          {c.screenshots.length > 0 && <div className="evidence-shots">{c.screenshots.map(shotLink)}</div>}
          {c.assertions.length > 0 && (
            <ul className="assertions">
              {c.assertions.map((a) => (
                <li key={`${a.step_id}-${a.label}`} data-tone={a.passed ? 'ok' : 'bad'}>
                  <span className="mono">{a.step_id}</span> {a.label} <strong className="mono">{a.passed ? 'PASS' : 'FAIL'}</strong>
                  {a.kind === 'visual' && ' (visual judgement, not proof)'}
                </li>
              ))}
            </ul>
          )}
        </>
      ),
    },
  ];

  if (!report || (!report.plan && report.issues.length === 0)) return null;
  return (
    <Panel
      title="Criteria and issues"
      meta={`${countOf(report.plan?.criteria.length ?? 0, 'criteria')} · ${countOf(report.issues.length, 'issues')}`}
    >
      {report.plan && (
        <DataTable
          label="Success criteria"
          noun="criteria"
          columns={columns}
          rows={report.plan.criteria}
          rowKey={(c) => c.id}
          state={state}
          onState={setState}
          testId="criteria-table"
          rowClassName={(c) => `tone-row-${critTone(c)}`}
        />
      )}
      {report.issues.length > 0 && (
        <ul className="issues" data-testid="issues">
          {report.issues.map((i) => (
            <li key={`${i.severity}-${i.title}-${i.plan_step ?? ''}`} className="issue" data-tone={toneOf(i.severity)}>
              <div className="issue-head">
                <Tag value={i.severity} />
                <strong>{i.title}</strong>
                {i.plan_step && <span className="mono cell-sub">{i.plan_step}</span>}
              </div>
              <p>{i.description}</p>
              {i.screenshot && <div className="evidence-shots">{shotLink(i.screenshot)}</div>}
            </li>
          ))}
        </ul>
      )}
      <Lightbox shots={shots} index={index} onIndex={setIndex} label="Evidence screenshot" />
    </Panel>
  );
}
