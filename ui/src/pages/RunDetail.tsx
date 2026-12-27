import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ArtifactsPanel, EgressPanel } from '../components/ArtifactsPanel.tsx';
import { Gallery } from '../components/Gallery.tsx';
import { LiveFeed, LiveProgress, StepLog } from '../components/LiveProgress.tsx';
import { ConfirmDialog } from '../components/Modal.tsx';
import { NetworkPanel } from '../components/NetworkPanel.tsx';
import { Banner } from '../components/Panel.tsx';
import { PlanPanel } from '../components/PlanPanel.tsx';
import { CriteriaPanel, EndedPanel, VerdictPanel } from '../components/ReportPanel.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { Tabs } from '../components/Tabs.tsx';
import { Time } from '../components/Time.tsx';
import { Timeline, timelineRows } from '../components/Timeline.tsx';
import { VideoPanel } from '../components/VideoPanel.tsx';
import { apiPost, errorText, type Plan, type RunDetail } from '../lib/api.ts';
import { groupScreenshots } from '../lib/gallery.ts';
import { useMounted, useNow, usePageTitle } from '../lib/hooks.ts';
import { currentParams, nav, replaceQuery, useHashParams } from '../lib/router.ts';
import { badgeOf, blockedCounts, EXIT_HELP, fmtClock, fmtCount, fmtDuration, fmtElapsed, RUNNER_DOWN } from '../lib/status.ts';
import { type RunTab, tabOf, withTab } from '../lib/tabs.ts';
import { type LinkState, useRunDetail } from '../lib/useRunDetail.ts';
import { NotFound } from './NotFound.tsx';

export const titleOf = (detail: RunDetail | null, id: string): string => {
  const t = (detail?.request as { form?: { title?: unknown } } | null)?.form?.title;
  return typeof t === 'string' && t ? t : (detail?.report?.title ?? id);
};

const modelOf = (detail: RunDetail | null): string | null =>
  detail?.report?.model ?? detail?.run?.model ?? ((detail?.request as { model?: unknown } | null)?.model as string | undefined) ?? null;

const LINK_TEXT: Record<LinkState, string> = { live: 'Live', connecting: 'Connecting…', reconnecting: 'Reconnecting…' };
const APPROVAL_TIMEOUT_S = 1800; // the harness default when the spec sets no approval_timeout_s
/** Stopping takes up to 30 s (the runner's grace period); after this, Cancel is offered again. */
const CANCEL_PATIENCE_MS = 60_000;

/** How long is left to approve the plan before the harness cancels the run. */
function ApprovalCountdown({ since, timeoutS }: { since: string; timeoutS: number }) {
  const deadline = Date.parse(since) + timeoutS * 1000;
  const left = (deadline - useNow(true)) / 1000;
  if (Number.isNaN(left)) return null;
  return left > 0 ? (
    <span>
      {' '}
      Time left: <strong className="mono">{fmtElapsed(left)}</strong> (until {fmtClock(new Date(deadline))}), then the run is cancelled.
    </span>
  ) : (
    <span> The approval time is over; the run is being cancelled.</span>
  );
}

function Readout({ k, children, tone, title }: { k: string; children: ReactNode; tone?: string; title?: string }) {
  return (
    <div className="readout" data-tone={tone} title={title}>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** What the run was asked to do, next to what it did. */
function TestBrief({ instructions, startUrl, open }: { instructions: string; startUrl: string; open: boolean }) {
  return (
    <details className="test-brief" data-testid="test-brief" open={open}>
      <summary>Test brief</summary>
      <dl>
        <dt>Instructions</dt>
        <dd className="brief-instructions">{instructions}</dd>
        <dt>Start URL</dt>
        <dd className="mono wrap-any">{startUrl}</dd>
      </dl>
    </details>
  );
}

function TabPanel({ id, active, children }: { id: RunTab; active: RunTab; children: ReactNode }) {
  // Every panel stays mounted (hidden when inactive) so filters, scroll, video
  // position and live SSE state survive tab switches.
  return (
    <div role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} hidden={active !== id} className="tab-panel">
      {children}
    </div>
  );
}

export function RunDetailPage({ id }: { id: string }) {
  const data = useRunDetail(id);
  const { detail, run, end, status, terminal, progress, shots } = data;
  const phase = status?.phase ?? null;
  const params = useHashParams();
  const tab = tabOf(params.get('tab'));
  const setTab = (t: RunTab) => replaceQuery(withTab(currentParams(), t));
  const mounted = useMounted();
  const heading = useRef<HTMLHeadingElement | null>(null);
  /** The control just used goes away or is disabled: keep the keyboard on this page. */
  const focusHeading = () => mounted.current && heading.current?.focus();
  const [rerunning, setRerunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [net, setNet] = useState<{ requests: number; failed: number } | null>(null);
  const onNet = useCallback((s: { requests: number; failed: number }) => setNet(s), []);

  const post = <T,>(sub: string, body: unknown): Promise<T> => apiPost<T>(`/api/runs/${id}/${sub}`, body);
  const onApprove = async (plan: Plan) => {
    await post('approve', { plan });
    await data.reload();
    focusHeading();
  };
  const onReject = async () => {
    await post('reject', {});
    await data.reload();
    focusHeading();
  };
  const onCancel = async () => {
    setCancelling(true);
    setActionError(null);
    try {
      await post('cancel', {});
      await data.reload();
    } catch (err) {
      setActionError(errorText(err));
      setCancelling(false);
    }
    focusHeading();
  };
  const onRerun = async () => {
    setRerunning(true);
    setActionError(null);
    try {
      const r = await post<{ run_id: string }>('rerun', {});
      if (mounted.current) nav(`/run/${r.run_id}`);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setRerunning(false);
    }
  };
  useEffect(() => {
    if (!cancelling) return;
    const t = window.setTimeout(() => setCancelling(false), CANCEL_PATIENCE_MS);
    return () => window.clearTimeout(t);
  }, [cancelling]);

  const statusText = run?.status ?? end?.status ?? phase ?? detail?.display_status ?? 'loading';
  const badge = badgeOf(statusText);
  const latestShot = shots.at(-1) ?? progress?.latest_screenshot ?? null;
  const currentPlanStep = progress?.plan_step ?? status?.plan_step ?? null;
  const awaiting = !terminal && phase === 'awaiting_approval';
  const report = detail?.report ?? null;
  const egress = run?.egress ?? report?.egress ?? null;
  const blocked = blockedCounts(egress);
  const error = actionError ?? data.error;
  const tokens = run?.tokens ?? progress?.counters.tokens ?? null;
  const exitCode = run ? run.exit_code : end?.exit_code;
  const steps = run?.steps ?? progress?.counters.steps ?? null;
  const evidenceCount = groupScreenshots(report, shots).reduce((n, g) => n + g.paths.length, 0);
  const eventCount = timelineRows(data.events).length;
  const showPlan = terminal || !(progress?.plan_steps.length ?? 0);
  const approvalTimeout = Number(detail?.spec?.approval_timeout_s ?? APPROVAL_TIMEOUT_S);
  const goal = String(detail?.spec?.goal ?? report?.instructions ?? '');
  const startUrl = String(detail?.spec?.start_url ?? report?.start_url ?? '');
  const title = titleOf(detail, id);
  usePageTitle(data.missing ? 'Run not found' : `${badge.text.toUpperCase()} · ${title}`);
  if (data.missing)
    return <NotFound title="Run not found">There is no run {id}. It may have been deleted, or the link is incomplete.</NotFound>;

  const planPanel = (
    <PlanPanel
      runId={id}
      plan={detail?.plan ?? null}
      reportSteps={report?.plan?.steps}
      liveSteps={progress?.plan_steps}
      currentStep={terminal ? null : currentPlanStep}
      ended={terminal}
      editable={awaiting}
      onApprove={onApprove}
      onReject={onReject}
    />
  );

  return (
    <div className="page run" data-tone={badge.terminal ? undefined : 'live'}>
      <header className="run-head">
        <p className="crumbs mono">
          <a href="#/" className="crumb-link">
            runs
          </a>
          <span aria-hidden="true">/</span>
          <span>{id}</span>
        </p>
        <div className="run-head-main">
          <div className="run-title">
            <h1 ref={heading} tabIndex={-1}>
              {title}
            </h1>
            <div className="run-state">
              <span role="status">
                <StatusBadge status={statusText} testId="phase" size="lg" />
                {cancelling && !terminal && <span className="hint"> Stopping the run; this can take about 30 seconds.</span>}
              </span>
              {currentPlanStep && !terminal && <span className="mono state-step">plan step {currentPlanStep}</span>}
              <span className="link-state" data-testid="link-state">
                {!terminal && data.link === 'live' && <span className="rec-dot" aria-hidden="true" />}
                {terminal ? 'Finished' : LINK_TEXT[data.link]}
              </span>
            </div>
          </div>
          <div className="run-actions">
            <button type="button" className="btn danger" disabled={terminal || cancelling} onClick={() => setConfirmCancel(true)}>
              {cancelling && !terminal ? 'Cancelling…' : 'Cancel'}
            </button>
            <button type="button" className="btn" disabled={rerunning} onClick={() => void onRerun()}>
              {rerunning ? 'Starting rerun…' : 'Rerun'}
            </button>
          </div>
        </div>
        <dl className="readouts">
          <Readout k="Model">{modelOf(detail) ?? run?.model ?? '—'}</Readout>
          <Readout k="Started">
            <Time iso={run?.started_at ?? null} />
          </Readout>
          <Readout k="Duration">
            {run ? fmtDuration(run.started_at ?? null, run.ended_at ?? null) : fmtElapsed(progress?.counters.elapsed_s)}
          </Readout>
          <Readout k="Steps">{steps ?? '—'}</Readout>
          <Readout k="Tokens in/out">{tokens ? `${fmtCount(tokens.input ?? 0)} / ${fmtCount(tokens.output ?? 0)}` : '—'}</Readout>
          <Readout k="Exit code" tone={exitCode ? 'bad' : undefined} title={EXIT_HELP}>
            {exitCode ?? '—'}
          </Readout>
          <Readout
            k="Blocked requests"
            tone={blocked.page ? 'bad' : undefined}
            title={`Requests by the tested pages to hosts this run may not reach. Chrome's own background traffic (${blocked.chrome} blocked) is not counted.`}
          >
            {egress ? blocked.page : '—'}
          </Readout>
          <Readout k="Chrome">{run?.chrome_version ?? report?.chrome_version ?? '—'}</Readout>
        </dl>
      </header>

      {error && <Banner tone="bad">{error}</Banner>}
      {!terminal && !error && detail?.runner_reachable === false && <Banner tone="warn">{RUNNER_DOWN}</Banner>}
      {awaiting && (
        <Banner tone="warn">
          <span role="status">
            <strong>Awaiting approval.</strong> The agent has planned this run and is paused. Review the plan below.
          </span>
          {status && <ApprovalCountdown since={status.updated_at} timeoutS={approvalTimeout} />}
        </Banner>
      )}

      <Tabs
        label="Run panels"
        active={tab}
        onSelect={setTab}
        tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'evidence', label: 'Evidence', count: evidenceCount },
          { id: 'timeline', label: 'Timeline', count: eventCount },
          { id: 'network', label: 'Network', count: net?.requests ?? null, alert: (net?.failed ?? 0) > 0 },
          { id: 'artifacts', label: 'Artifacts' },
        ]}
      />

      <TabPanel id="overview" active={tab}>
        {goal && <TestBrief instructions={goal} startUrl={startUrl} open={awaiting} />}
        {awaiting && planPanel}
        {!terminal && !awaiting && (
          <>
            <div className="monitor">
              <LiveFeed runId={id} shot={latestShot} label={currentPlanStep ?? badge.text} />
              <LiveProgress progress={progress} fallbackPhase={phase} plan={detail?.plan ?? null} />
            </div>
            <StepLog progress={progress} />
          </>
        )}
        {end && <EndedPanel end={end} />}
        <VerdictPanel runId={id} report={report} run={run} />
        {report?.artifacts.video !== null && <VideoPanel runId={id} data={data.chapters} />}
        <CriteriaPanel runId={id} report={report} />
        {!awaiting && showPlan && planPanel}
      </TabPanel>
      <TabPanel id="evidence" active={tab}>
        <Gallery runId={id} report={report} names={shots} />
      </TabPanel>
      <TabPanel id="timeline" active={tab}>
        <Timeline events={data.events} maxRows={terminal ? undefined : 200} />
      </TabPanel>
      <TabPanel id="network" active={tab}>
        {detail ? (
          <NetworkPanel
            runId={id}
            live={!terminal}
            active={tab === 'network'}
            preset={String(detail.spec?.network ?? 'limited')}
            onSummary={onNet}
          />
        ) : (
          <p className="empty">Loading…</p>
        )}
      </TabPanel>
      <TabPanel id="artifacts" active={tab}>
        <div className="split">
          <EgressPanel egress={egress} />
          {detail && <ArtifactsPanel runId={id} files={detail.artifacts ?? []} terminal={terminal} />}
        </div>
      </TabPanel>
      <ConfirmDialog
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        onConfirm={() => void onCancel()}
        title="Cancel this run?"
        confirmLabel="Cancel run"
        keepLabel="Keep running"
      >
        The agent stops and the run ends without a verdict. This cannot be undone, but you can rerun it.
      </ConfirmDialog>
    </div>
  );
}
