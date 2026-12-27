import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { abortAfter, RunCancelled, raceAbort, watchCancel } from './agent/abort.ts';
import { Budget, BudgetExceeded } from './agent/budget.ts';
import type { AssertionRecord, ModelClient } from './agent/contract.ts';
import { type AgentOutcome, resizePng, runAgent } from './agent/loop.ts';
import { createModel } from './agent/model.ts';
import type { Evaluation, Plan } from './agent/plan.ts';
import { parsePlan } from './agent/plan.ts';
import { assertionLogText, evaluatorShots, runEvaluator, runPlanner, stepLogText } from './agent/planner.ts';
import { computePlanVerdict, computeVerdict, exitCode } from './agent/verdict.ts';
import { isAllowedOrigin, loadConfig, loadTestSpec, type TestSpec } from './config.ts';
import { Cursor } from './cursor.ts';
import { markBackground, summarizeAccessLog } from './egress.ts';
import type { RunStatus, Status } from './events.ts';
import { EventLog } from './events.ts';
import { checkExpectation, InteractionEngine } from './interaction.ts';
import { NetworkLog } from './network.ts';
import type { Chapter } from './postprocess/chapters.ts';
import { runPostprocess, setChaptersVerdict } from './postprocess/render.ts';
import { ScreenRecorder } from './recorder.ts';
import { buildReportJson, renderReportHtml, renderReportMd } from './report/report.ts';
import type { ExpectResult } from './report/types.ts';
import { loadSecrets, redact, redactDeep } from './secrets.ts';
import { Session } from './session.ts';

const CONTROL_DIR = process.env.CONTROL_DIR ?? '/control';
const PROXY_LOG = '/proxy-logs/access.log';
/** Evaluation has its own allowance: a run that used up timeout_s still gets its report. */
const EVALUATOR_TIMEOUT_MS = 300_000;
const POSTPROCESS_TIMEOUT_MS = 1_800_000;
/** A cancelled run keeps the video of what it did until then. */
const RENDER_CANCELLED_RUNS = true;

const message = (err: unknown) => redact(err instanceof Error ? err.message : String(err));
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** Readers poll these files, so they must never see a partial one. */
function writeAtomic(file: string, text: string): void {
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null; // not produced by this run
  }
}

/** Why the control plane wants the run to stop, or null while it does not. The runner may leave a reason in the file. */
function cancelReason(): string | null {
  try {
    return fs.readFileSync(path.join(CONTROL_DIR, 'cancel'), 'utf8').trim().slice(0, 300) || 'Run cancelled';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'Run cancelled';
  }
}

/** §15.2 approval gate: the plan to execute, or why there is none. Rejects with RunCancelled on a cancel. */
async function awaitApproval(plan: Plan, timeoutMs: number, signal: AbortSignal): Promise<{ plan: Plan } | { cancelled: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const approval = JSON.parse(fs.readFileSync(path.join(CONTROL_DIR, 'approval.json'), 'utf8')) as {
        decision?: string;
        plan?: unknown;
      };
      if (approval.decision === 'approve') return { plan: approval.plan ? parsePlan(approval.plan) : plan }; // validated again
      if (approval.decision === 'reject') return { cancelled: 'Plan rejected' };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    }
    await raceAbort(sleep(1000), signal);
  }
  return { cancelled: 'Plan approval timed out' };
}

/**
 * Copies the proxy log (§6.6). Squid logs a tunnel when it closes, so after model calls this waits
 * for the :3129 line (20 s at most) and for the file to settle; a cancelled run takes what is there.
 */
async function collectEgress(runDir: string, waitForModelLine: boolean, cancelled: AbortSignal) {
  let prev = -1;
  for (let i = 0; i < 25 && !cancelled.aborted; i++) {
    const log = fs.existsSync(PROXY_LOG) ? fs.readFileSync(PROXY_LOG, 'utf8') : null;
    const waiting = waitForModelLine && !log?.includes(':3129') && i < 20;
    if (!waiting && i > 1 && (log?.length ?? -1) === prev) break;
    prev = log?.length ?? -1;
    await sleep(1000);
  }
  if (!fs.existsSync(PROXY_LOG)) {
    fs.appendFileSync(path.join(runDir, 'logs', 'harness.log'), `WARN: ${PROXY_LOG} missing; egress summary unavailable\n`);
    return null;
  }
  const access = fs.readFileSync(PROXY_LOG, 'utf8');
  fs.writeFileSync(path.join(runDir, 'logs', 'proxy-access.log'), redact(access));
  return summarizeAccessLog(access);
}

async function main(): Promise<number> {
  let cfg: ReturnType<typeof loadConfig>;
  let spec: TestSpec;
  try {
    cfg = loadConfig();
    spec = loadTestSpec(cfg.testFile);
  } catch (err) {
    console.error(`ERROR: ${message(err)}`); // no run directory yet, so no run.json either
    return exitCode('ERROR');
  }
  // This container's uid is rarely that of the person who runs it: let them delete the run again (§9).
  process.umask(0);
  const runDir = path.join(cfg.artifactRoot, cfg.runId);
  fs.mkdirSync(runDir, { recursive: false }); // fails if it exists
  fs.mkdirSync(path.join(runDir, 'logs'));
  fs.mkdirSync(path.join(runDir, 'screenshots'));
  const assetsDir = path.join(path.dirname(cfg.testFile), 'assets');
  const inRun = (...p: string[]) => path.join(runDir, ...p);

  const writeStatus = (phase: string) =>
    writeAtomic(inRun('status.json'), JSON.stringify({ phase, plan_step: null, step_id: null, updated_at: new Date().toISOString() }));

  // Cancelling interrupts whatever is in flight. SIGTERM means the container is about to be killed
  // (compose down), so it also cuts post-processing short to leave time for run.json.
  const cancel = new AbortController();
  const terminated = new AbortController();
  const stopWatching = watchCancel(cancel, cancelReason);
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      cancel.abort(new RunCancelled(cancelReason() ?? undefined));
      terminated.abort(new RunCancelled('Run cancelled during post-processing'));
    });
  }

  const startedAt = new Date().toISOString();
  const log = new EventLog(inRun('events.jsonl'));
  const network = new NetworkLog(inRun('network.jsonl'));
  const recorder = new ScreenRecorder({ display: cfg.display, width: cfg.screen.width, height: cfg.screen.height, fps: 30 });
  const budget = new Budget({ timeout_s: spec.timeout_s, max_model_tokens: spec.max_model_tokens });

  let status = 'ERROR' as RunStatus; // assigned in closures, which narrowing does not see
  let summary = '';
  let decided = false; // the test itself has a verdict, whatever fails while wrapping up
  let chromeVersion = 'unknown';
  let outcome: AgentOutcome = { claimed: 'FAILED', summary: 'not run' };
  let session: Session | null = null;
  let plan: Plan | null = null;
  const planStatus: Record<string, string> = {};
  const stepNotes: Record<string, string> = {};
  const assertions: AssertionRecord[] = [];
  const stepDones: { plan_step: string; status: Status }[] = [];
  const stepShots = new Map<string, string>();
  let evaluation: Evaluation | null = null;
  let expectResults: ExpectResult[] | null = null;

  const warn = (what: string, err: unknown) => fs.appendFileSync(inRun('logs', 'harness.log'), `WARN: ${what}: ${message(err)}\n`);

  /** Ends the run with the status an interruption or error stands for. */
  const fail = (what: string, err: unknown) => {
    if (err instanceof RunCancelled) {
      if (status !== 'CANCELLED') summary = err.message;
      status = 'CANCELLED'; // exit 4, whatever failed before (§6.6)
      return;
    }
    if (status === 'CANCELLED') return warn(what, err); // trouble while wrapping up does not change what the user asked for
    if (err instanceof BudgetExceeded) {
      status = 'FAILED';
      decided = true;
      summary = err.message;
      return;
    }
    // Not a verdict on the site under test, but one already reached must not get lost.
    const before = decided ? ` (The test itself had ended ${status}: ${summary})` : '';
    decided = false;
    status = 'ERROR';
    summary = `${what}: ${message(err)}${before}`;
  };

  /** Browser phase: record, run the agent, check expectations, evaluate, compute the verdict. */
  const execute = async (model: ModelClient): Promise<void> => {
    writeStatus('running');
    const running = AbortSignal.any([cancel.signal, budget.deadline()]);
    const isAllowed = (u: string) => isAllowedOrigin(u, spec);
    session = await raceAbort(Session.connect(cfg.cdpUrl, cfg.screen, spec.allowed_origins, isAllowed, network), running);
    chromeVersion = session.browser.version();
    log.emit({ type: 'RUN_START', run_id: cfg.runId, test: spec.name, screen: cfg.screen, chrome_version: chromeVersion, model: model.id });
    const videoStartMs = await raceAbort(recorder.start(inRun('raw.mkv'), inRun('logs', 'ffmpeg-record.log')), running);
    log.emit({ type: 'RECORDING_START', file: 'raw.mkv', video_start_ms: videoStartMs });

    const cursor = new Cursor(cfg.screen);
    const engine = new InteractionEngine({ session, cursor, log, screen: cfg.screen, isAllowedUrl: isAllowed, signal: running });
    try {
      await engine.navigate('s0000', `Open ${spec.name}`, spec.start_url);
      outcome = await runAgent({
        engine,
        session,
        log,
        model,
        spec,
        budget,
        screen: cfg.screen,
        runDir,
        plan: plan ?? undefined,
        planStatus,
        stepNotes,
        assetsDir: fs.existsSync(assetsDir) ? assetsDir : undefined,
        signal: running,
        assertions,
        stepDones,
        stepShots,
      });
    } catch (err) {
      if (!(err instanceof BudgetExceeded)) throw err;
      outcome = { claimed: 'FAILED', summary: err.message, budgetExceeded: true };
    }
    if (outcome.cancelled) throw new RunCancelled(outcome.summary);
    const failIfCompromised = () => {
      if (session?.violation) throw new Error(session.violation);
      if (recorder.failure) throw new Error(`Recording failed: ${recorder.failure}`);
    };
    failIfCompromised();

    const budgetExceeded = outcome.budgetExceeded ?? false;
    if (spec.expect && !budgetExceeded) {
      const results: ExpectResult[] = [];
      for (const e of spec.expect) results.push(await checkExpectation(session, e, { signal: cancel.signal }));
      expectResults = results;
    }
    try {
      const { page } = session;
      const shot = await session.guard(() => page.screenshot(), { ms: 10_000, signal: cancel.signal });
      const size = model.imageSize(cfg.screen);
      const same = size.width === cfg.screen.width && size.height === cfg.screen.height;
      fs.writeFileSync(inRun('screenshots', 'final.png'), same ? shot : await resizePng(shot, size));
    } catch (err) {
      cancel.signal.throwIfAborted();
      warn('no final screenshot', err); // an open dialog or a hung page: the run can do without it
    }
    if (plan) {
      writeStatus('evaluating');
      const shots = evaluatorShots(assertions, stepShots, 7);
      if (fs.existsSync(inRun('screenshots', 'final.png'))) shots.push('screenshots/final.png');
      const timeout = abortAfter(EVALUATOR_TIMEOUT_MS, () => new Error(`no answer within ${EVALUATOR_TIMEOUT_MS / 1000}s`));
      const signal = AbortSignal.any([cancel.signal, timeout]);
      try {
        const inputs = {
          spec,
          plan,
          stepLog: stepLogText(log.events),
          assertions: assertionLogText(assertions),
          summary: outcome.summary,
          screenshots: shots.map((p) => ({ name: path.basename(p), png: fs.readFileSync(inRun(p)) })),
        };
        evaluation = redactDeep(await raceAbort(runEvaluator(model, inputs, { signal, budget }), signal));
      } catch (err) {
        if (err instanceof RunCancelled) throw err;
        throw new Error(`Evaluator error: ${message(err)}`);
      }
      fs.writeFileSync(inRun('evaluation.json'), json(evaluation));
    }
    // A late redirect or a cancel during the checks above still counts.
    failIfCompromised();
    cancel.signal.throwIfAborted();

    // Verdict (§6.4 / §15.5) — computed before RUN_END so the event carries the real status.
    const { claimed, agentFinished = false, assertionFailed = false } = outcome;
    const base = { claimed, summary: outcome.summary, agentFinished, budgetExceeded, expectResults };
    const verdict =
      plan && evaluation
        ? computePlanVerdict({ ...base, assertions, stepDones, plan, evaluation })
        : computeVerdict({ ...base, assertionFailed });
    status = verdict.status;
    summary = verdict.reason;
    decided = true;
  };

  writeStatus('planning');
  try {
    if (spec.secrets) loadSecrets(Object.keys(spec.secrets));
    const model = createModel(cfg);
    // §15.2: the planner runs before the browser connects; no page content is involved.
    const planning = AbortSignal.any([cancel.signal, budget.deadline()]);
    try {
      plan = await raceAbort(runPlanner(model, spec, { signal: planning, budget }), planning);
    } catch (err) {
      if (err instanceof RunCancelled || err instanceof BudgetExceeded) throw err;
      throw new Error(`Planner error: ${message(err)}`);
    }
    let refused: string | null = null;
    if (plan) {
      fs.writeFileSync(inRun('plan.json'), json(plan));
      if (spec.review_plan) {
        writeStatus('awaiting_approval');
        budget.pause(); // the reviewer's time is not the run's (§6.1)
        const decision = await awaitApproval(plan, (spec.approval_timeout_s ?? 1800) * 1000, cancel.signal);
        budget.resume();
        if ('plan' in decision) {
          plan = decision.plan;
          fs.writeFileSync(inRun('plan.json'), json(plan));
        } else refused = decision.cancelled;
      }
      for (const s of plan.steps) planStatus[s.id] = 'open';
    }
    if (refused) fail('', new RunCancelled(refused));
    else await execute(model);
  } catch (err) {
    fail('Harness error', err);
  }

  try {
    summary ||= 'No summary was given.';
    log.emit({ type: 'RUN_END', status, summary });
    await recorder.stop();
    log.emit({ type: 'RECORDING_STOP' });
    await raceAbort(
      network.close(),
      abortAfter(5_000, () => new Error('it did not close')),
    ).catch((err) => warn('network log', err)); // evidence only, never a reason to fail the run
  } catch (err) {
    fail('Harness error', err);
  } finally {
    await log.close();
  }

  let egress: Awaited<ReturnType<typeof collectEgress>> = null;
  try {
    egress = await collectEgress(runDir, cfg.provider !== 'stub' && budget.totalTokens > 0, cancel.signal);
    egress &&= markBackground(egress, network.hosts);
  } catch (err) {
    fail('Harness error: could not read proxy access log', err);
  }

  let rendered = false;
  if (fs.existsSync(inRun('raw.mkv')) && (RENDER_CANCELLED_RUNS || status !== 'CANCELLED')) {
    try {
      writeStatus('postprocessing');
      const timeout = abortAfter(POSTPROCESS_TIMEOUT_MS, () => new Error('timed out'));
      await raceAbort(runPostprocess(runDir), AbortSignal.any([terminated.signal, timeout]));
      rendered = true;
    } catch (err) {
      fail('Post-processing error', err);
      fs.rmSync(inRun('final.mp4'), { force: true }); // incomplete
    }
  }
  stopWatching();

  const endedAt = new Date().toISOString();
  const tokens = budget.usage;
  const screenshots = (plan?.steps ?? []).flatMap((s) => {
    const p = stepShots.get(s.id);
    return p ? [{ plan_step: s.id as string | null, path: p }] : [];
  });
  if (fs.existsSync(inRun('screenshots', 'final.png'))) screenshots.push({ plan_step: null, path: 'screenshots/final.png' });

  // §15.6 report files for every run, before run.json: its appearance tells readers all is there.
  try {
    const report = redactDeep(
      buildReportJson({
        run_id: cfg.runId,
        status,
        summary,
        agent_summary: outcome.agentFinished ? outcome.summary : null,
        expectations: expectResults,
        model: cfg.agentModel,
        chrome_version: chromeVersion,
        started_at: startedAt,
        ended_at: endedAt,
        tokens,
        egress,
        spec,
        plan,
        planStatus,
        stepNotes,
        stepDones,
        assertions,
        evaluation,
        chapters: readJson<{ chapters: Chapter[] }>(inRun('chapters.json'))?.chapters ?? [],
        screenshots,
        files: { video: rendered, raw_video: fs.existsSync(inRun('raw.mkv')), chapters_vtt: fs.existsSync(inRun('chapters.vtt')) },
      }),
    );
    const files = { 'report.md': renderReportMd(report), 'report.html': renderReportHtml(report), 'report.json': json(report) };
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(inRun(name), text);
  } catch (err) {
    fail('Report error', err);
  }

  const code = exitCode(status);
  const timemap = readJson<{ duration_raw_s?: number; duration_out_s?: number }>(inRun('timemap.json'));
  const run = {
    run_id: cfg.runId,
    test: spec.name,
    status,
    summary,
    exit_code: code,
    started_at: startedAt,
    ended_at: endedAt,
    chrome_version: chromeVersion,
    playwright_version: (await import('playwright-core/package.json', { with: { type: 'json' } })).default.version,
    model: cfg.agentModel,
    steps: outcome.steps ?? 0,
    tokens,
    egress,
    durations: { raw_s: timemap?.duration_raw_s ?? null, final_s: timemap?.duration_out_s ?? null },
  };
  try {
    setChaptersVerdict(runDir, status, redact(summary)); // something may have failed since RUN_END
  } catch (err) {
    warn('chapters.json', err);
  }
  writeStatus('done');
  writeAtomic(inRun('run.json'), json(redactDeep(run)));
  console.log(redact(`${status}: ${summary}`).replace(/\s+/g, ' ')); // run-test.sh shows this last line
  return code;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(redact(err instanceof Error ? (err.stack ?? err.message) : String(err)));
    console.error(`ERROR: ${redact(message(err)).replace(/\s+/g, ' ')}`);
    process.exit(2);
  });
