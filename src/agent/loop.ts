import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import type { TestSpec } from '../config.ts';
import type { EventLog, Size, Status } from '../events.ts';
import { errorText } from '../http-util.ts';
import type { InteractionEngine } from '../interaction.ts';
import { AssertionFailure } from '../interaction.ts';
import { expandForCheck, literalSecretIn, redact, redactDeep, resolvePlaceholders, SecretBindingError } from '../secrets.ts';
import { DialogOpened, type Session } from '../session.ts';
import { RunCancelled, raceAbort } from './abort.ts';
import { type AgentAction, AgentTurn, agentWireSchema, normalizeEnums } from './actions.ts';
import { type Budget, BudgetExceeded } from './budget.ts';
import type { AssertionRecord, ModelClient, NextInput, Observation, StepRecord } from './contract.ts';
import { imageToScreen } from './coords.ts';
import { maskObservation } from './mask.ts';
import type { Plan } from './plan.ts';
import { provesCriterion } from './verdict.ts';

const MAX_CONSECUTIVE_FAILURES = 3;
const HISTORY_WINDOW = 12;
const MAX_FINISH_NUDGES = 2;

/**
 * §15.3 finish nudge: done:PASSED is not accepted while a criterion lacks a PASSED
 * deterministic assertion naming it (assert_visual does not count, §6.4). At most
 * MAX_FINISH_NUDGES reminders; a third done:PASSED with gaps is accepted and the run ends UNVERIFIED (§15.5).
 */
export function finishNudge(
  criteria: { id: string; description: string }[],
  assertions: Pick<AssertionRecord, 'criterion' | 'passed' | 'kind'>[],
  nudges: number,
): { decision: 'nudge' | 'accept'; unproven: { id: string; description: string }[] } {
  const proven = new Set(assertions.filter(provesCriterion).map((a) => a.criterion));
  const unproven = criteria.filter((c) => !proven.has(c.id));
  return { decision: unproven.length > 0 && nudges < MAX_FINISH_NUDGES ? 'nudge' : 'accept', unproven };
}

export interface AgentContext {
  engine: InteractionEngine;
  session: Session;
  log: EventLog;
  model: ModelClient;
  spec: TestSpec;
  budget: Budget;
  screen: Size;
  runDir: string; // artifacts/<run_id>
  plan?: Plan;
  planStatus?: Record<string, string>;
  /** Directory holding declared upload assets (resolved names map to files here). */
  assetsDir?: string;
  /** Interrupts whatever is in flight, with RunCancelled or BudgetExceeded as its reason. The engine must have the same one. */
  signal: AbortSignal;
  /** Verdict/evaluator bookkeeping, filled in by runAgent. */
  assertions: AssertionRecord[];
  stepDones: { plan_step: string; status: Status }[];
  /** plan step id -> notes of its latest step_done, for the report. */
  stepNotes: Record<string, string>;
  /** plan step id -> last observation screenshot path (relative), for the evaluator. */
  stepShots: Map<string, string>;
}

export interface AgentOutcome {
  claimed: Status;
  summary: string;
  /** The agent ended the run with `done`, so `summary` is its own claim. */
  agentFinished?: boolean;
  assertionFailed?: boolean;
  steps?: number;
  cancelled?: boolean;
  budgetExceeded?: boolean;
}

/** Resizes a PNG buffer via ffmpeg (stdin/stdout) when the model needs a different size. */
export async function resizePng(png: Buffer, to: Size): Promise<Buffer> {
  return execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'png_pipe',
      '-i',
      '-',
      '-vf',
      `scale=${to.width}:${to.height}`,
      '-f',
      'image2pipe',
      '-vcodec',
      'png',
      '-',
    ],
    { input: png, maxBuffer: 64 * 1024 * 1024 },
  );
}

/**
 * Stub-only feature: a script turn may carry `"ref_for": {"role": "...", "name": "..."}`
 * instead of `ref`; the loop resolves it to the ref of the matching aria-snapshot line
 * (`- <role> "<name>" ... [ref=eN] ...`). Returns the rewritten raw action object.
 */
export function resolveRefFor(raw: unknown, ariaSnapshot: string | undefined): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const refFor = obj.ref_for as { role?: string; name?: string } | undefined;
  if (!refFor) return raw;
  const out = { ...obj };
  delete out.ref_for;
  if (ariaSnapshot) {
    for (const line of ariaSnapshot.split('\n')) {
      // Attributes may follow the ref, then `:` (children) or `: text`; a key with `: ` in its name is single-quoted.
      const m = /^- '?([a-z]+) ("(?:[^"\\]|\\.)*")((?: \[[^\]]*\])+)/.exec(line.trim());
      const ref = m && /\[ref=(\w+)\]/.exec(m[3]);
      if (ref && m[1] === refFor.role && m[2] === JSON.stringify(refFor.name)) {
        out.ref = ref[1];
        return out;
      }
    }
  }
  out.ref = 'e0'; // unresolved: will fail validation as a stale ref
  return out;
}

const OBSERVE_ATTEMPTS = 4;
const OBSERVE_CALL_MS = 30_000;

/** Values of the page's password fields, all frames and open shadow roots, so that maskObservation can hide them. */
async function passwordValues(page: Page): Promise<string[]> {
  const perFrame = page.frames().map((f) =>
    f
      .locator('input[type=password]')
      .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))
      .catch((err) => {
        if (f.isDetached()) return [];
        throw err; // unknown values: the snapshot must not be used
      }),
  );
  return (await Promise.all(perFrame)).flat();
}

async function observeOnce(ctx: AgentContext, stepId: string): Promise<Observation> {
  const { session, signal } = ctx;
  const { page, dialog } = session;
  const obs: Observation = { step_id: stepId, url: page.url(), title: '' };
  if (dialog) {
    obs.dialog = {
      type: dialog.type() as 'alert' | 'confirm' | 'prompt',
      message: dialog.message(),
      default_value: dialog.defaultValue(),
    };
    return maskObservation(obs); // while a dialog is open the page is blocked: no title, screenshot or snapshot
  }
  const optional = <T>(work: () => Promise<T>, ms: number) =>
    session.guard(work, { ms, signal }).catch((err) => {
      if (err instanceof DialogOpened || signal.aborted) throw err;
      return undefined;
    });
  obs.title = (await optional(() => page.title(), 5_000)) ?? '';
  const imageSize = ctx.model.imageSize(ctx.screen);
  const shot = await session.guard(() => page.screenshot(), { ms: OBSERVE_CALL_MS, signal });
  const png = imageSize.width === ctx.screen.width && imageSize.height === ctx.screen.height ? shot : await resizePng(shot, imageSize);
  obs.screenshot = { png, width: imageSize.width, height: imageSize.height };
  const snapshot = await optional(async () => {
    const aria = await page.ariaSnapshot({ mode: 'ai' });
    return { aria, passwords: await passwordValues(page) };
  }, OBSERVE_CALL_MS);
  obs.aria_snapshot = snapshot?.aria;
  fs.mkdirSync(path.join(ctx.runDir, 'screenshots'), { recursive: true });
  fs.writeFileSync(path.join(ctx.runDir, 'screenshots', `${stepId}.png`), png);
  return maskObservation(obs, snapshot?.passwords);
}

/** Observes the page (redacted, §2.6), starting over when a dialog opens, the active page changes or a navigation gets in the way. */
async function observe(ctx: AgentContext, stepId: string): Promise<Observation> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await observeOnce(ctx, stepId);
    } catch (err) {
      ctx.signal.throwIfAborted();
      if (attempt >= OBSERVE_ATTEMPTS) throw err;
      if (!(err instanceof DialogOpened)) await new Promise((r) => setTimeout(r, 300));
    }
  }
}

function assetPaths(ctx: AgentContext, files: string[]): string[] {
  const dir = ctx.assetsDir;
  if (!dir) throw new Error('upload: no assets directory is configured for this run');
  const declared = ctx.spec.assets ?? [];
  const dirReal = fs.realpathSync(dir);
  return files.map((f) => {
    if (!declared.includes(f)) throw new Error(`upload: '${f}' is not a declared asset`);
    if (/[/\\]/.test(f) || f.includes('\0') || f === '..' || f === '.') throw new Error(`upload: invalid file name '${f}'`);
    const abs = path.join(dirReal, f);
    const real = fs.realpathSync(abs); // throws if missing
    if (!real.startsWith(`${dirReal}${path.sep}`)) throw new Error(`upload: '${f}' escapes the assets directory`);
    if (!fs.statSync(real).isFile()) throw new Error(`upload: '${f}' is not a regular file`);
    return real;
  });
}

/** A secret may only be entered through its placeholder, which is what enforces its binding (§6.5). */
function refuseLiteralSecret(text: string | null): void {
  const name = text && literalSecretIn(text);
  if (name) throw new SecretBindingError(`text contains the value of secret ${name}; use {{secret:${name}}} instead`);
}

async function execute(ctx: AgentContext, stepId: string, action: AgentAction): Promise<void> {
  const { engine, spec, screen, model } = ctx;
  const imageSize = model.imageSize(screen);
  const ps = 'plan_step' in action ? action.plan_step : null;
  if (ctx.plan && ps !== null && !ctx.plan.steps.some((st) => st.id === ps)) throw new Error(`plan_step '${ps}' is not in the plan`);
  switch (action.kind) {
    case 'navigate':
      return engine.navigate(stepId, action.label, action.url, ps);
    case 'click':
      return engine.click(stepId, action.label, action.ref, ps);
    case 'click_at':
      return engine.clickAt(stepId, action.label, imageToScreen({ x: action.x, y: action.y }, imageSize, screen), ps);
    case 'type': {
      refuseLiteralSecret(action.text);
      const resolve = /\{\{secret:[A-Za-z0-9_]+\}\}/.test(action.text)
        ? async (el: Locator) =>
            resolvePlaceholders(
              action.text,
              spec,
              await el.evaluate((e) => ({ origin: location.origin, inputType: (e as HTMLInputElement).type ?? '' })),
            )
        : undefined;
      return engine.type(stepId, action.label, action.ref, action.text, action.mode, resolve, ps);
    }
    case 'press':
      return engine.press(stepId, action.label, action.key, ps);
    case 'scroll':
      return engine.scroll(stepId, action.label, imageToScreen({ x: action.x, y: action.y }, imageSize, screen), action.dy, ps);
    case 'dialog':
      refuseLiteralSecret(action.prompt_text);
      return engine.respondToDialog(stepId, action.label, action.accept, action.prompt_text ?? undefined, ps);
    case 'assert_visible':
      return engine.assertVisible(stepId, action.label, action.role, expandForCheck(action.name), 5_000, ps);
    case 'assert_text':
      return engine.assertText(stepId, action.label, action.role, expandForCheck(action.name), expandForCheck(action.contains), 5_000, ps);
    case 'assert_url':
      return engine.assertUrl(stepId, action.label, action.matches, ps);
    case 'assert_visual':
      return engine.recordVerdict(stepId, action.label, action.verdict, action.reasoning, ps);
    case 'step_done':
      if (!action.plan_step) throw new Error('step_done requires plan_step');
      await engine.stepDone(stepId, action.label, action.plan_step, action.status, action.notes);
      if (ctx.planStatus) ctx.planStatus[action.plan_step] = action.status;
      ctx.stepNotes[action.plan_step] = redact(action.notes);
      ctx.stepDones.push({ plan_step: action.plan_step, status: action.status });
      return;
    case 'upload':
      return engine.upload(stepId, action.label, action.ref, () => assetPaths(ctx, action.files), ps);
    case 'done':
      return;
  }
}

/** The first line of an error, without Playwright's method name: what a person needs to know. */
const plain = (err: unknown): string =>
  errorText(err)
    .split('\n')[0]
    .replace(/^[a-zA-Z]+\.[a-zA-Z]+: /, '')
    .slice(0, 300);

export async function runAgent(ctx: AgentContext): Promise<AgentOutcome> {
  const { log, model, spec, budget, signal } = ctx;
  const history: StepRecord[] = [];
  let failures = 0;
  let finishNudges = 0;
  let currentPlanStep: string | null = null;
  let steps = 0;
  fs.mkdirSync(path.join(ctx.runDir, 'agent'), { recursive: true });
  const transcript = fs.createWriteStream(path.join(ctx.runDir, 'agent', 'transcript.jsonl'), { flags: 'wx' });

  /** The harness ends the run: the plan step it was in failed, and the report says why. */
  const stop = (summary: string, steps: number, more: Partial<AgentOutcome> = {}): AgentOutcome => {
    if (currentPlanStep) {
      if (ctx.planStatus) ctx.planStatus[currentPlanStep] = 'FAILED';
      ctx.stepNotes[currentPlanStep] = summary;
    }
    return { claimed: 'FAILED', summary, steps, ...more };
  };
  const giveUp = (last: string, steps: number) =>
    stop(redact(`Gave up after ${failures} failed actions in a row. The last one${last}`), steps);

  try {
    for (let n = 1; n <= (spec.max_steps ?? 40); n++) {
      budget.check(); // throws BudgetExceeded (wall clock, tokens)
      if (ctx.session.violation) throw new Error(`Session violation: ${ctx.session.violation}`);
      signal.throwIfAborted();
      steps = n;
      const stepId = `s${String(n).padStart(4, '0')}`;
      log.emit({ type: 'THINKING_START', step_id: stepId });
      const started = Date.now();
      const observation = await observe(ctx, stepId);
      const input: NextInput = {
        spec,
        observation,
        history: history.slice(-HISTORY_WINDOW),
        schema: agentWireSchema(ctx.plan),
        plan: ctx.plan,
        planStatus: ctx.planStatus,
      };
      const reply = await raceAbort(model.next(input, { signal }), signal);
      budget.addTokens(reply.usage);
      transcript.write(
        `${JSON.stringify({
          step_id: stepId,
          model: model.id,
          latency_ms: Date.now() - started,
          usage: reply.usage,
          observation: {
            url: observation.url,
            title: observation.title,
            screenshot: observation.screenshot ? `screenshots/${stepId}.png` : null,
            screenshot_size: observation.screenshot ? { width: observation.screenshot.width, height: observation.screenshot.height } : null,
            dialog: observation.dialog ?? null,
          },
          raw: redactDeep(reply.raw),
          ...(reply.error && { error: redact(reply.error) }),
        })}\n`,
      );
      const normalized = normalizeEnums(reply.raw);
      let rewired = normalized;
      if (normalized !== null && typeof normalized === 'object' && !Array.isArray(normalized) && 'action' in normalized) {
        const turn = normalized as Record<string, unknown>;
        let action = turn.action;
        if (action !== null && typeof action === 'object' && !Array.isArray(action)) {
          // agentWireSchema hoists label/plan_step to the turn object; fold them back so
          // AgentTurn still validates the full per-action shape. `done` has neither field.
          const a = { ...(action as Record<string, unknown>) };
          if (a.kind !== 'done') {
            a.label ??= turn.label;
            // plan_step may legitimately be null in the action (no plan) — ??= would
            // overwrite it with a missing turn field, so fill only when absent.
            if (a.plan_step === undefined) a.plan_step = turn.plan_step ?? null;
          }
          action = a;
        }
        rewired = { action: resolveRefFor(action, observation.aria_snapshot) };
      }
      const parsed = AgentTurn.safeParse(rewired);
      log.emit({ type: 'THINKING_END', step_id: stepId });
      budget.check(); // the turn that crosses a limit does not count, not even a done

      if (!parsed.success) {
        const why = reply.error ?? errorText(parsed.error);
        history.push({ step_id: stepId, result: 'FAILED', error: redact(`Invalid action: ${why}`) });
        if (++failures >= MAX_CONSECUTIVE_FAILURES) return giveUp(` was not a valid action: ${why}`, n);
        continue;
      }
      const { action } = parsed.data;
      if (action.kind === 'done') {
        // §15.3 finish nudge: a claimed PASSED with unproven criteria is fed back as a
        // normal turn (the FAILED history entry renders in the next user text).
        if (action.status === 'PASSED' && ctx.plan) {
          const nudge = finishNudge(ctx.plan.criteria, ctx.assertions, finishNudges);
          if (nudge.decision === 'nudge') {
            finishNudges += 1;
            const list = nudge.unproven.map((c) => `${c.id} (${c.description})`).join(', ');
            history.push({
              step_id: stepId,
              action,
              result: 'FAILED',
              error: `Criteria still unproven: ${list}. Assert them on the CURRENT page state, or finish with done FAILED.`,
            });
            continue;
          }
        }
        return { claimed: action.status, summary: action.summary, agentFinished: true, steps: n };
      }
      if (ctx.plan && !('plan_step' in action && action.plan_step !== null)) {
        history.push({ step_id: stepId, action, result: 'FAILED', error: 'Action missing plan_step (required when a plan exists)' });
        if (++failures >= MAX_CONSECUTIVE_FAILURES) return giveUp(`, "${action.label}", did not name its plan step`, n);
        continue;
      }
      const ps = 'plan_step' in action ? action.plan_step : null;
      if (ps) currentPlanStep = ps;
      if (currentPlanStep && observation.screenshot) ctx.stepShots.set(currentPlanStep, `screenshots/${stepId}.png`);
      const record = (passed: boolean) => {
        if (!('criterion' in action)) return;
        const kind = action.kind.slice('assert_'.length) as AssertionRecord['kind'];
        ctx.assertions.push({ step_id: stepId, label: action.label, criterion: action.criterion, passed, kind });
      };

      try {
        await execute(ctx, stepId, action);
        record(true);
        history.push({ step_id: stepId, action, result: 'PASSED' });
        failures = 0;
      } catch (err) {
        signal.throwIfAborted();
        // Only a check that ran and failed fails the run; an unusable one goes back to the agent.
        if (err instanceof AssertionFailure) {
          record(false);
          return stop(redact(`${action.label}: ${err.message}`), n, { assertionFailed: true });
        }
        history.push({ step_id: stepId, action, result: 'FAILED', error: redact(String(err)) });
        if (++failures >= MAX_CONSECUTIVE_FAILURES) return giveUp(`, "${action.label}", failed: ${plain(err)}`, n);
      }
    }
    return { claimed: 'FAILED', summary: 'Step budget exhausted', steps: spec.max_steps ?? 40 };
  } catch (err) {
    if (!(err instanceof RunCancelled || err instanceof BudgetExceeded)) throw err;
    return {
      claimed: 'FAILED',
      summary: err.message,
      cancelled: err instanceof RunCancelled,
      budgetExceeded: err instanceof BudgetExceeded,
      steps,
    };
  } finally {
    await new Promise<void>((resolve) => transcript.end(resolve));
  }
}
