import { errors, type Locator, type Page } from 'playwright-core';
import { raceAbort } from './agent/abort.ts';
import { testRegex } from './bounded-regex.ts';
import type { Expectation } from './config.ts';
import type { Cursor } from './cursor.ts';
import type { ActionKind, ActionMode, EventLog, Point, Size, Status } from './events.ts';
import { clampToScreen } from './geometry.ts';
import type { ExpectResult } from './report/types.ts';
import { expandForCheck, expandForUrlCheck, redact } from './secrets.ts';
import { DialogOpened, type Session } from './session.ts';

export class AssertionFailure extends Error {
  /** What was there instead. */
  readonly seen: string;
  constructor(message: string, seen = message) {
    super(message);
    this.seen = seen;
  }
}

/**
 * `page.goto` resolves on any HTTP response, so an error page (including Squid's own
 * DNS-failure / denied pages, marked with `X-Squid-Error`) would otherwise count as a
 * successful navigation. Returns the failure message, or null when the response is OK.
 */
export function navigationError(url: string, status: number | null, headers: Record<string, string> = {}): string | null {
  if (status === null || status < 400) return null;
  const proxy = headers['x-squid-error'];
  if (proxy?.startsWith('ERR_ACCESS_DENIED')) return blockedNavigation(url);
  return `Navigation to ${url} returned HTTP ${status}${proxy ? ` (proxy error: ${proxy})` : ''}`;
}

const blockedNavigation = (url: string): string => `${url} was blocked by this run's network setting`;

/** Over https a refusal of the proxy reaches the page as a failed tunnel, without a reason. */
const tunnelError = (url: string, err: unknown): unknown =>
  String(err).includes('ERR_TUNNEL_CONNECTION_FAILED')
    ? new Error(`${url} could not be reached: it is blocked by this run's network setting, or the site is down`)
    : err;

type StepMeta = { step_id: string; label: string; action: ActionKind; mode: ActionMode; plan_step?: string | null };
type AriaRole = Parameters<Page['getByRole']>[0];
/**
 * Performs one input inside a step. `completes` means the action is done once this input is delivered,
 * so a dialog it opens (a click on a confirm() button) is its effect and not a failure.
 */
type Act = <T>(work: () => Promise<T>, completes?: boolean) => Promise<T>;

const ACTION_MAX_MS = 60_000; // above every timeout inside an action; bounds calls that have none (mouse, keyboard)
const ASSERT_TIMEOUT_MS = 5_000;
const TARGET_TIMEOUT_MS = 10_000; // the agent saw the element a moment ago
const POLL_MS = 100;
const KEY_DELAY_MS = 40;
const TYPING_MS = 15_000; // a long text is typed faster, so that it fits here
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const byRole = (page: Page, role: string, name: string): Locator => page.getByRole(role as AriaRole, { name, exact: true });

async function waitVisible(el: Locator, what: string, timeoutMs: number): Promise<void> {
  try {
    await el.waitFor({ state: 'visible', timeout: timeoutMs });
  } catch (err) {
    if (err instanceof errors.TimeoutError) throw new AssertionFailure(`Expected ${what} to be visible`, 'it did not appear');
    throw err;
  }
}

/** Page text for a message: redacted before it is cut, so no part of a secret survives. */
const excerpt = (text: string): string => {
  const t = redact(text).replace(/\s+/g, ' ').trim();
  return t.length > 200 ? `${t.slice(0, 200)}…` : t;
};

async function waitText(el: Locator, what: string, contains: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let seen: string | null = null;
  try {
    for (;;) {
      // biome-ignore lint/performance/useDomNodeTextContent: innerText is the visible text the spec requires
      const text = await el.innerText({ timeout: Math.max(1, deadline - Date.now()) });
      seen = text;
      if (text.includes(contains) && (await el.isVisible())) return;
      if (Date.now() >= deadline) break;
      await sleep(POLL_MS);
    }
  } catch (err) {
    if (!(err instanceof errors.TimeoutError)) throw err;
  }
  const got = seen === null ? 'it did not appear' : `it says "${excerpt(seen)}"`;
  throw new AssertionFailure(`Expected ${what} to contain "${contains}", but ${got}`, got);
}

/** `matches` may hold {{secret:NAME}}; the message keeps it, because redact() would not find an escaped value. */
async function waitUrl(session: Session, matches: string, timeoutMs: number): Promise<void> {
  const pattern = expandForUrlCheck(matches);
  const deadline = Date.now() + timeoutMs;
  for (let tested: string | null = null; ; await sleep(POLL_MS)) {
    const url = session.page.url();
    if (url !== tested && testRegex(pattern, url)) return;
    tested = url;
    if (Date.now() >= deadline) throw new AssertionFailure(`Expected URL to match ${matches}, got ${url}`, `it is ${url}`);
  }
}

/** An expectation in words, with {{secret:NAME}} placeholders as written. */
export const describeExpectation = (e: Expectation): string => {
  if (e.kind === 'url') return `URL matches ${e.matches}`;
  return e.kind === 'visible' ? `${e.role} "${e.name}" is visible` : `${e.role} "${e.name}" contains "${e.contains}"`;
};

/**
 * Evaluates one `spec.expect` entry (§6.4) with the same waits as the assert_* actions; {{secret:NAME}} stands
 * for the real value. One that cannot be evaluated has failed; rejects only with the signal's reason.
 */
export async function checkExpectation(
  session: Session,
  e: Expectation,
  { timeoutMs = ASSERT_TIMEOUT_MS, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ExpectResult> {
  const result = { check: describeExpectation(e), passed: true, error: null };
  try {
    if (e.kind === 'url') {
      await raceAbort(waitUrl(session, e.matches, timeoutMs), signal);
      return result;
    }
    const what = `${e.role} "${e.name}"`;
    const el = byRole(session.page, e.role, expandForCheck(e.name));
    const check = () =>
      e.kind === 'visible' ? waitVisible(el, what, timeoutMs) : waitText(el, what, expandForCheck(e.contains), timeoutMs);
    await session.guard(check, { ms: timeoutMs + 1_000, signal });
    return result;
  } catch (err) {
    signal?.throwIfAborted();
    const error = redact(err instanceof AssertionFailure ? err.seen : err instanceof Error ? err.message : String(err))
      .split('\n')[0]
      .slice(0, 500);
    return { ...result, passed: false, error };
  }
}

export interface EngineDeps {
  session: Session;
  cursor: Cursor;
  log: EventLog;
  screen: Size;
  isAllowedUrl: (url: string) => boolean;
  /** Ends the action in flight (cancel, wall clock): it is logged as FAILED and rejects with the signal's reason. */
  signal?: AbortSignal;
}

export class InteractionEngine {
  private readonly session: Session;
  private readonly cursor: Cursor;
  private readonly log: EventLog;
  private readonly screen: Size;
  private readonly isAllowedUrl: (url: string) => boolean;
  private readonly signal: AbortSignal | undefined;

  constructor(deps: EngineDeps) {
    this.session = deps.session;
    this.cursor = deps.cursor;
    this.log = deps.log;
    this.screen = deps.screen;
    this.isAllowedUrl = deps.isAllowedUrl;
    this.signal = deps.signal;
  }

  private get page(): Page {
    return this.session.page;
  }

  /** False once step() has closed the step: whatever it abandoned must not log or act. */
  private isOpen(stepId: string): boolean {
    const last = this.log.events.findLast((e) => e.type === 'ACTION_START' || e.type === 'ACTION_END');
    return last?.type === 'ACTION_START' && last.step_id === stepId;
  }

  /**
   * Every action goes through here, and only this emits its ACTION_END. The signal interrupts any action;
   * one that uses the page (`onPage`) is also bounded and interrupted by dialogs.
   */
  private async step(meta: StepMeta, fn: (act: Act) => Promise<void>, onPage = true): Promise<void> {
    this.log.emit({ type: 'ACTION_START', ...meta });
    let delivered = false;
    const act: Act = async (work, completes = true) => {
      if (!this.isOpen(meta.step_id)) throw new Error('The action has already ended');
      this.signal?.throwIfAborted();
      this.session.assertNoDialog();
      delivered = completes;
      return work();
    };
    try {
      this.signal?.throwIfAborted();
      if (onPage) {
        await this.session
          .guard(() => fn(act), { ms: ACTION_MAX_MS, signal: this.signal })
          .catch((err) => {
            if (!(delivered && err instanceof DialogOpened)) throw err;
          });
      } else await raceAbort(fn(act), this.signal);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.log.emit({ type: 'ACTION_END', step_id: meta.step_id, status: 'FAILED', error });
      throw err;
    }
    this.log.emit({ type: 'ACTION_END', step_id: meta.step_id, status: 'PASSED' });
  }

  /** Scrolls the element into view, logs its on-screen box, and optionally glides the cursor to it. */
  private async target(stepId: string, el: Locator, glide: boolean): Promise<void> {
    await el.scrollIntoViewIfNeeded({ timeout: TARGET_TIMEOUT_MS });
    const box = await el.boundingBox();
    if (!box) throw new Error('Element has no bounding box (not visible)');
    const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
    if (this.isOpen(stepId)) this.log.emit({ type: 'ACTION_TARGET', step_id: stepId, point, box });
    if (glide) await this.cursor.glideTo(point);
  }

  /** The element a ref of the last snapshot stands for. One that is gone fails at once instead of waiting for it. */
  private async byRef(ref: string): Promise<Locator> {
    const el = this.page.getByRef(ref);
    if ((await el.count()) === 0) throw new Error(`Element ${ref} is no longer on the page`);
    return el;
  }

  private async pointAt(stepId: string, raw: Point): Promise<Point> {
    const point = clampToScreen(raw, this.screen);
    this.log.emit({ type: 'ACTION_TARGET', step_id: stepId, point });
    await this.cursor.glideTo(point);
    return point;
  }

  navigate(stepId: string, label: string, url: string, planStep?: string | null) {
    return this.step({ step_id: stepId, label, action: 'navigate', mode: 'PAGE', plan_step: planStep ?? null }, async (act) => {
      if (!this.isAllowedUrl(url)) throw new Error(`${url} is not a site this test may open (start URL and allowed origins)`);
      const res = await act(() =>
        this.page.goto(url, { waitUntil: 'load' }).catch((err) => {
          throw tunnelError(url, err);
        }),
      );
      const err = res && navigationError(url, res.status(), res.headers());
      if (err) throw new Error(err);
    });
  }

  click(stepId: string, label: string, ref: string, planStep?: string | null) {
    return this.step({ step_id: stepId, label, action: 'click', mode: 'ELEMENT', plan_step: planStep ?? null }, async (act) => {
      const el = await this.byRef(ref);
      await this.target(stepId, el, true);
      await act(() => el.click());
    });
  }

  clickAt(stepId: string, label: string, screenPoint: Point, planStep?: string | null) {
    return this.step({ step_id: stepId, label, action: 'click', mode: 'COORDINATE', plan_step: planStep ?? null }, async (act) => {
      const p = await this.pointAt(stepId, screenPoint);
      await act(() => this.page.mouse.click(p.x, p.y));
    });
  }

  /** `text` may contain secret placeholders; `resolve` turns it into the final value inside the step. */
  type(
    stepId: string,
    label: string,
    ref: string,
    text: string,
    mode: 'replace' | 'append',
    resolve?: (el: Locator) => Promise<string>,
    planStep?: string | null,
  ) {
    return this.step({ step_id: stepId, label, action: 'type', mode: 'ELEMENT', plan_step: planStep ?? null }, async (act) => {
      const el = await this.byRef(ref);
      const value = resolve ? await resolve(el) : text;
      await this.target(stepId, el, true);
      await act(() => el.click(), false);
      await act(() => (mode === 'replace' ? el.fill('') : el.press('End')), false);
      const chars = [...value];
      const delay = Math.min(KEY_DELAY_MS, TYPING_MS / chars.length);
      // One call per key, so that typing stops when the step ends instead of resuming after a dialog.
      for (const char of chars) await act(() => this.page.keyboard.type(char, { delay }), false);
    });
  }

  press(stepId: string, label: string, key: string, planStep?: string | null) {
    return this.step({ step_id: stepId, label, action: 'press', mode: 'PAGE', plan_step: planStep ?? null }, (act) =>
      act(() => this.page.keyboard.press(key)),
    );
  }

  scroll(stepId: string, label: string, screenPoint: Point, dy: number, planStep?: string | null) {
    return this.step({ step_id: stepId, label, action: 'scroll', mode: 'COORDINATE', plan_step: planStep ?? null }, async (act) => {
      const p = await this.pointAt(stepId, screenPoint);
      await act(() => this.page.mouse.move(p.x, p.y), false);
      await act(() => this.page.mouse.wheel(0, dy));
    });
  }

  respondToDialog(stepId: string, label: string, accept: boolean, promptText?: string, planStep?: string | null) {
    return this.step(
      { step_id: stepId, label, action: 'dialog', mode: 'PAGE', plan_step: planStep ?? null },
      async () => {
        const dialog = this.session.takeDialog();
        const answer = () => (accept ? dialog.accept(promptText) : dialog.dismiss());
        await this.session.guard(answer, { ms: ACTION_MAX_MS }).catch((err) => {
          if (!(err instanceof DialogOpened)) throw err; // answering one dialog may open the next
        });
      },
      false,
    );
  }

  /** Assertions never move the cursor: hovering could change the state being asserted. */
  assertVisible(stepId: string, label: string, role: string, name: string, timeoutMs = ASSERT_TIMEOUT_MS, planStep?: string | null) {
    return this.step({ step_id: stepId, label, action: 'assert', mode: 'ELEMENT', plan_step: planStep ?? null }, async () => {
      const el = byRole(this.page, role, name);
      await waitVisible(el, `${role} "${name}"`, timeoutMs);
      await this.target(stepId, el, false);
    });
  }

  assertText(
    stepId: string,
    label: string,
    role: string,
    name: string,
    contains: string,
    timeoutMs = ASSERT_TIMEOUT_MS,
    planStep?: string | null,
  ) {
    return this.step({ step_id: stepId, label, action: 'assert', mode: 'ELEMENT', plan_step: planStep ?? null }, async () => {
      const el = byRole(this.page, role, name);
      await waitVisible(el, `${role} "${name}"`, timeoutMs);
      await this.target(stepId, el, false);
      await waitText(el, `${role} "${name}"`, contains, timeoutMs);
    });
  }

  /** Records a visual assertion judged by the agent from the screenshot it was just given. */
  recordVerdict(stepId: string, label: string, status: Status, reasoning: string, planStep?: string | null) {
    return this.step(
      { step_id: stepId, label, action: 'assert', mode: 'AGENT', plan_step: planStep ?? null },
      async () => {
        if (status === 'FAILED') throw new AssertionFailure(reasoning);
      },
      false,
    );
  }

  /** Asserts the URL matches a regular expression, waiting for a pending redirect (§15.3 assert_url). */
  assertUrl(stepId: string, label: string, matches: string, planStep?: string | null) {
    return this.step(
      { step_id: stepId, label, action: 'assert', mode: 'AGENT', plan_step: planStep ?? null },
      async () => {
        await waitUrl(this.session, matches, ASSERT_TIMEOUT_MS);
      },
      false,
    );
  }

  /**
   * §15.3 upload: setInputFiles when the ref IS a file input, otherwise click it while
   * waiting for the filechooser event (Playwright intercepts it; no native dialog).
   */
  upload(stepId: string, label: string, ref: string, resolvePaths: () => string[], planStep?: string | null) {
    return this.step({ step_id: stepId, label, action: 'upload', mode: 'ELEMENT', plan_step: planStep ?? null }, async (act) => {
      const absPaths = resolvePaths(); // validation errors land inside the ACTION pair
      const el = await this.byRef(ref);
      await this.target(stepId, el, true);
      const isFileInput = await el.evaluate((e) => e instanceof HTMLInputElement && e.type === 'file');
      if (isFileInput) {
        await act(() => el.setInputFiles(absPaths));
        return;
      }
      const [chooser] = await Promise.all([this.page.waitForEvent('filechooser', { timeout: 5000 }), act(() => el.click(), false)]);
      await act(() => chooser.setFiles(absPaths));
    });
  }

  /** §15.3 step_done: an AGENT-mode ACTION pair that closes a plan step with the agent's verdict. */
  stepDone(stepId: string, label: string, planStep: string, status: Status, notes: string) {
    this.log.emit({ type: 'ACTION_START', step_id: stepId, label, action: 'step', mode: 'AGENT', plan_step: planStep });
    this.log.emit({ type: 'ACTION_END', step_id: stepId, status, notes });
    return Promise.resolve();
  }
}
