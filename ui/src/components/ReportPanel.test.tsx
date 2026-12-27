import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Report } from '../lib/api.ts';
import { CriteriaPanel, critStatus, EndedPanel, VerdictPanel, verdictStats } from './ReportPanel.tsx';

const report = {
  run_id: 'r',
  status: 'FAILED',
  summary: '1 criterion not met',
  timing: { started_at: '2026-10-31T12:00:00Z', ended_at: '2026-10-31T12:01:05Z' },
  plan: {
    title: 't',
    steps: [],
    criteria: [
      { id: 'c1', description: 'a', verified: true, evaluator_status: 'MET', evidence: '', screenshots: [], assertions: [] },
      { id: 'c2', description: 'b', verified: false, evaluator_status: 'NOT_MET', evidence: '', screenshots: [], assertions: [] },
      { id: 'c3', description: 'c', verified: false, evaluator_status: 'MET', evidence: '', screenshots: [], assertions: [] },
    ],
  },
  issues: [
    { severity: 'high', title: 'x', description: '', plan_step: null, screenshot: null },
    { severity: 'low', title: 'y', description: '', plan_step: null, screenshot: null },
  ],
  conclusions: '<b>not html</b>',
  assertions: [
    { step_id: 's1', label: 'u', criterion: null, passed: true },
    { step_id: 's2', label: 'v', criterion: null, passed: false },
  ],
} as unknown as Report;

afterEach(cleanup);

describe('VerdictPanel', () => {
  it('counts criteria, assertions and issues by severity', () => {
    expect(verdictStats(report)).toEqual({ met: 1, criteria: 3, sev: { high: 1, medium: 0, low: 1 }, assertions: 2, assertionsPassed: 1 });
  });

  it('renders the verdict with escaped conclusions', () => {
    const v = render(<VerdictPanel runId="r" report={report} run={null} />);
    expect(v.getByTestId('verdict').textContent).toContain('FAILED');
    expect(v.getByTestId('conclusions').textContent).toContain('<b>not html</b>');
    expect(v.getByTestId('conclusions').querySelector('b')).toBeNull();
    expect(v.getByText('1m 05s')).toBeTruthy();
    expect(v.getByTestId('report-panel').getAttribute('data-tone')).toBe('bad');
  });

  it('sets the agent claim apart from the reason and lists the expected results', () => {
    const r = {
      ...report,
      agent_summary: 'All done!',
      expectations: [{ check: 'heading "Hi" is visible', passed: false, error: 'not there' }],
    };
    const v = render(<VerdictPanel runId="r" report={r} run={null} />);
    expect(v.getByTestId('agent-claim').textContent).toContain('All done!');
    expect(v.getByTestId('expectations').textContent).toMatch(/FAILED.*heading "Hi" is visible.*not there/);
    cleanup();
    const same = render(<VerdictPanel runId="r" report={{ ...r, agent_summary: r.summary }} run={null} />);
    expect(same.queryByTestId('agent-claim')).toBeNull();
  });

  it('falls back to run.json for terminal runs without a report', () => {
    const v = render(
      <VerdictPanel runId="r" report={null} run={{ run_id: 'r', status: 'CANCELLED', summary: 'cancelled by user', exit_code: 4 }} />,
    );
    expect(v.getByText('CANCELLED')).toBeTruthy();
    expect(v.getByText('cancelled by user')).toBeTruthy();
    expect(v.queryByTestId('verdict')).toBeNull();
    expect(render(<VerdictPanel runId="r" report={null} run={null} />).container.innerHTML).toBe('');
  });
});

describe('CriteriaPanel', () => {
  it('calls a criterion with a failed check not met, whatever the evaluator says', () => {
    const c = {
      id: 'c1',
      description: 'a',
      verified: false,
      evaluator_status: 'MET',
      evidence: '',
      screenshots: [],
      assertions: [{ step_id: 's1', label: 'u', passed: false }],
    };
    expect(critStatus(c)).toBe('NOT MET (a check failed)');
    expect(critStatus({ ...c, evaluator_status: 'NOT_MET' })).toBe('NOT_MET');
    const v = render(<CriteriaPanel runId="r" report={{ ...report, plan: { title: 't', steps: [], criteria: [c] } }} />);
    expect(v.getByTestId('criteria-table').querySelector('.tag')?.getAttribute('data-tone')).toBe('bad');
  });

  it('never presents an unproven MET as met', () => {
    const v = render(<CriteriaPanel runId="r" report={report} />);
    const tag = v.getByTestId('criteria-table').querySelectorAll('tbody tr')[2]?.querySelector('.tag');
    expect(tag?.textContent).toBe('UNVERIFIED (evaluator: MET)');
    expect(tag?.getAttribute('data-tone')).toBe('warn');
  });
});

describe('EndedPanel', () => {
  it('shows the exit code, the error and the log tail', () => {
    const v = render(<EndedPanel end={{ status: 'ERROR', error: 'compose up failed', exit_code: 125, log_tail: 'daemon: port in use' }} />);
    expect(v.getByText('exit code 125')).toBeTruthy();
    expect(v.getByText('compose up failed')).toBeTruthy();
    expect(v.getByText('daemon: port in use')).toBeTruthy();
    expect(v.getByTestId('ended-panel').getAttribute('data-tone')).toBe('bad');
  });
});
