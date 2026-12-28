#!/usr/bin/env node
/**
 * Retakes the product screenshots in docs/screenshots and the site poster.
 *
 * Needs a running console and a runner that serves the fixture sites (`FIXTURES=1 just dev`), the
 * fixture credentials, ffmpeg with libwebp, and Chrome. It creates its own runs, and refuses a
 * console that already has some: their titles would end up in the pictures.
 *
 * SCREENSHOT_BASE    console URL (default http://127.0.0.1:7070)
 * SCREENSHOT_CHROME  browser binary (default: the installed Google Chrome)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright-core';
import { cancelled, checkout, discount, type ShowcaseRun } from './runs.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(ROOT, 'docs/screenshots');
const POSTER = path.join(ROOT, 'site/public/poster.png');
const BASE = process.env.SCREENSHOT_BASE ?? 'http://127.0.0.1:7070';
const TERMINAL = ['PASSED', 'FAILED', 'UNVERIFIED', 'CANCELLED', 'ERROR'];
const VIEWPORT = { width: 1440, height: 900 };
const MAX_KB = 250; // per picture: a larger one means that something other than the console is in it

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-shots-'));
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'inherit' });

async function api<T>(route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin: BASE, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${route}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

type Row = { run_id: string; status: string };
const listRuns = async (): Promise<Row[]> => {
  const data = await api<Row[] | { runs: Row[] }>('/api/runs');
  return Array.isArray(data) ? data : data.runs;
};

const create = async (run: ShowcaseRun): Promise<string> => (await api<{ run_id: string }>('/api/runs', { ...run, model: 'stub' })).run_id;

/** Waits for a run's status, and stops early when the run ended another way. */
async function waitStatus(id: string, wanted: string[]): Promise<void> {
  const deadline = Date.now() + 240_000;
  for (;;) {
    const status = (await listRuns()).find((r) => r.run_id === id)?.status.toUpperCase() ?? '';
    if (wanted.includes(status)) return;
    if (TERMINAL.includes(status) || Date.now() > deadline) throw new Error(`run ${id} is '${status}', expected ${wanted.join(' or ')}`);
    await sleep(700);
  }
}

/** The page as WebP. Playwright only writes PNG and JPEG, so ffmpeg does the compression. */
async function shoot(page: Page, name: string): Promise<void> {
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(300);
  const png = path.join(tmp, `${name}.png`);
  const webp = path.join(OUT, `${name}.webp`);
  await page.screenshot({ path: png, animations: 'disabled' });
  ffmpeg('-i', png, '-c:v', 'libwebp', '-preset', 'text', '-quality', '80', '-compression_level', '6', webp);
  const kb = Math.round(fs.statSync(webp).size / 1024);
  console.log(`${name}.webp  ${Math.round(fs.statSync(png).size / 1024)} KB -> ${kb} KB`);
  if (kb > MAX_KB) throw new Error(`${name}.webp is ${kb} KB; the limit is ${MAX_KB} KB`);
}

async function openRun(page: Page, id: string, tab?: string): Promise<void> {
  await page.goto(`${BASE}/#/run/${id}${tab ? `?tab=${tab}` : ''}`);
  await page.getByTestId('phase').waitFor();
}

/** Seeks the recording to a chapter and holds that frame. */
async function showChapter(page: Page, label: string): Promise<void> {
  await page.getByTestId('chapter-list').locator('.chapter', { hasText: label }).first().click();
  const video = page.getByTestId('run-video');
  await page.waitForTimeout(1200);
  await video.evaluate((v: HTMLVideoElement) => v.pause());
  await page.waitForFunction(() => {
    const v = document.querySelector<HTMLVideoElement>('video[data-testid="run-video"]');
    return v !== null && !v.seeking && v.readyState >= 2;
  });
}

async function fillBlogForm(page: Page): Promise<void> {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/specs/blog.json'), 'utf8')) as { goal: string; start_url: string };
  const stub = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/stub/blog.json'), 'utf8')) as { turns: Record<string, unknown>[] };
  stub.turns = stub.turns.map((t) => ({ ...t, sleep_ms: 1200 })); // slow enough to photograph
  await page.goto(`${BASE}/#/new`);
  await page.waitForSelector('#f-model option[value="stub"]', { state: 'attached' });
  await page.fill('#f-title', 'Publish a blog post');
  await page.fill('#f-instructions', spec.goal);
  await page.fill('#f-start', spec.start_url);
  await page.selectOption('#f-model', 'stub');
  await page.fill('#f-hosts', 'app.test:80');
  await page.fill('#f-stub', JSON.stringify(stub));
  for (const cred of ['TEST_USER_EMAIL', 'TEST_USER_EMAIL:email', 'TEST_USER_PASSWORD', 'TEST_USER_PASSWORD:password'])
    await page.check(`[data-cred="${cred}"]`);
  await page.setInputFiles('#f-assets', path.join(ROOT, 'tests/specs/assets/hero.png'));
  await page.check('#f-review');
}

async function main(): Promise<void> {
  if ((await listRuns()).length > 0)
    throw new Error('the console already has runs, and their titles would show in the screenshots; use a checkout with an empty data/');
  fs.mkdirSync(OUT, { recursive: true });

  console.log('recording the background runs…');
  const passedId = await create(checkout);
  const failedId = await create(discount);
  await waitStatus(passedId, ['PASSED']);
  await waitStatus(failedId, ['FAILED']);
  const cancelledId = await create(cancelled);
  const cancelling = waitStatus(cancelledId, ['RUNNING'])
    .then(() => api(`/api/runs/${cancelledId}/cancel`, {}))
    .then(() => waitStatus(cancelledId, ['CANCELLED']));
  cancelling.catch(() => {}); // reported where it is awaited

  const executablePath = process.env.SCREENSHOT_CHROME;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 2, colorScheme: 'dark', timezoneId: 'UTC' });
    const page = await context.newPage();

    await fillBlogForm(page);
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      document.querySelector('#f-stub')?.scrollTo(0, 0);
    });
    await shoot(page, 'new-run');
    await page.click('button[type="submit"]');
    await page.waitForURL(/#\/run\/[0-9a-f-]+/);
    const id = /#\/run\/([0-9a-f-]+)/.exec(page.url())?.[1] ?? '';

    await page.getByTestId('plan-panel').locator('input').first().waitFor({ timeout: 120_000 });
    await cancelling;
    await shoot(page, 'plan-review');
    await page.click('button:has-text("Approve plan")');

    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step-log"] tbody tr').length >= 9, null, {
      timeout: 120_000,
    });
    await shoot(page, 'live-run');
    await page.goto(`${BASE}/#/`);
    await page.locator('[data-testid="runs-table"] tbody tr').nth(3).waitFor();
    await shoot(page, 'runs-board');
    await waitStatus(id, ['PASSED']);

    await openRun(page, id);
    await page.getByTestId('verdict').waitFor();
    await showChapter(page, 'Upload hero image');
    await page.evaluate(() => window.scrollTo(0, 0));
    await shoot(page, 'run-passed');
    await page.getByTestId('run-video').scrollIntoViewIfNeeded();
    await page.getByTestId('run-video').evaluate((v) => v.closest('.panel')?.scrollIntoView());
    await shoot(page, 'recording');

    await openRun(page, id, 'evidence');
    await page.waitForFunction(() =>
      [...document.querySelectorAll<HTMLImageElement>('[data-testid="gallery"] img')].every((i) => i.complete && i.naturalWidth > 0),
    );
    await shoot(page, 'evidence');
    await openRun(page, id, 'timeline');
    await page.locator('[data-testid="timeline"] tbody tr').first().waitFor();
    await shoot(page, 'timeline');
    await openRun(page, id, 'network');
    await page.waitForTimeout(1000);
    await shoot(page, 'network');
    await openRun(page, id, 'artifacts');
    await shoot(page, 'artifacts');

    await openRun(page, failedId);
    await page.getByTestId('verdict').waitFor();
    await showChapter(page, 'Order listed at $12.00');
    await page.evaluate(() => window.scrollTo(0, 0));
    await shoot(page, 'run-failed');

    // Link previews do not all accept WebP, so the poster is a PNG with a 256-colour palette.
    ffmpeg(
      ...['-i', path.join(tmp, 'run-passed.png')],
      ...['-vf', 'scale=1600:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none'],
      ...['-compression_level', '100', '-pred', 'none', POSTER],
    );
    console.log(`poster.png  ${Math.round(fs.statSync(POSTER).size / 1024)} KB`);
  } finally {
    await browser.close();
  }
}

try {
  await main();
} catch (err) {
  console.error(`screenshots: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
