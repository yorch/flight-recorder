import { type Browser, chromium, type Dialog, type Page } from 'playwright-core';
import { abortAfter, raceAbort } from './agent/abort.ts';
import type { Size } from './events.ts';
import type { NetworkLog } from './network.ts';

/** A JS dialog is open: the page is blocked, so Playwright calls on it would hang until it is answered. */
export class DialogOpened extends Error {}

export interface GuardOptions {
  ms: number;
  signal?: AbortSignal;
}

export class Session {
  readonly browser: Browser;
  page: Page; // the active page: the most recently opened one that is still open
  violation: string | null = null; // set on a disallowed navigation or a page that breaks the invariant; fails the run

  private openDialog: Dialog | null = null;
  private dialogGate = new AbortController(); // aborted while a dialog is open
  private readonly screen: Size;
  private readonly allowedOrigins: string[];
  private readonly isAllowedUrl: (url: string) => boolean;
  private readonly network: NetworkLog | null;

  private constructor(
    browser: Browser,
    page: Page,
    screen: Size,
    allowedOrigins: string[],
    isAllowedUrl: (url: string) => boolean,
    network: NetworkLog | null,
  ) {
    this.browser = browser;
    this.page = page;
    this.screen = screen;
    this.allowedOrigins = allowedOrigins;
    this.isAllowedUrl = isAllowedUrl;
    this.network = network;
  }

  static async connect(
    cdpUrl: string,
    screen: Size,
    allowedOrigins: string[],
    isAllowedUrl: (url: string) => boolean,
    network: NetworkLog | null = null,
  ): Promise<Session> {
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = browser.contexts()[0];
    if (!context) throw new Error('No browser context over CDP');
    const session = new Session(browser, context.pages()[0] ?? (await context.newPage()), screen, allowedOrigins, isAllowedUrl, network);
    await session.adopt(session.page);
    context.on('page', (page) => {
      session.adopt(page).catch((err) => {
        if (!page.isClosed()) session.violation ??= String(err); // a popup may close itself while loading
      });
    });
    return session;
  }

  /** The open JS dialog awaiting the agent's `dialog` action (§6.5), if any. */
  get dialog(): Dialog | null {
    return this.openDialog;
  }

  /** Hands the open dialog over to be answered; from here on only a new dialog interrupts guard(). */
  takeDialog(): Dialog {
    const dialog = this.openDialog;
    if (!dialog) throw new Error('No dialog is open');
    this.clearDialog(dialog);
    return dialog;
  }

  /** Throws DialogOpened while a dialog is open. */
  assertNoDialog(): void {
    this.dialogGate.signal.throwIfAborted();
  }

  private clearDialog(dialog: Dialog): void {
    if (this.openDialog !== dialog) return;
    this.openDialog = null;
    this.dialogGate = new AbortController();
  }

  /**
   * Runs Playwright work that has no usable timeout of its own. Rejects with DialogOpened when a dialog
   * is or gets open, with the signal's reason when it aborts, and with an error after `ms`.
   */
  async guard<T>(work: () => Promise<T>, { ms, signal }: GuardOptions): Promise<T> {
    const expired = abortAfter(ms, () => new Error(`The page did not respond within ${Math.round(ms / 1000)}s`));
    const stop = AbortSignal.any([this.dialogGate.signal, expired, ...(signal ? [signal] : [])]);
    stop.throwIfAborted();
    return raceAbort(work(), stop);
  }

  private checkOrigin(url: string): void {
    if (url === 'about:blank' || !URL.canParse(url)) return;
    const { origin } = new URL(url);
    if (!this.allowedOrigins.includes(origin) && !this.isAllowedUrl(url)) this.violation = `Navigated outside allowed_origins: ${origin}`;
  }

  private async adopt(page: Page): Promise<void> {
    this.network?.attach(page); // §15.6: headers-only request/response log
    page.on('dialog', (d) => {
      if (d.type() === 'beforeunload') {
        d.accept().catch(() => {}); // the page may already be gone
        return;
      }
      this.openDialog = d;
      this.dialogGate.abort(new DialogOpened(`A JS ${d.type()} dialog is open; answer it with the dialog action first`));
    });
    page.on('dialogclosed', (d) => this.clearDialog(d));
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) this.checkOrigin(frame.url());
    });
    this.checkOrigin(page.url()); // a popup's first navigation commits before its `page` event
    page.on('close', () => {
      if (this.openDialog?.page() === page) this.clearDialog(this.openDialog);
      if (this.page === page) this.page = page.context().pages().at(-1) ?? page;
    });
    await page.waitForLoadState('domcontentloaded');
    const geo = await page.evaluate(() => ({ sx: screenX, sy: screenY, w: innerWidth, h: innerHeight, dpr: devicePixelRatio }));
    if (geo.sx !== 0 || geo.sy !== 0 || geo.w !== this.screen.width || geo.h !== this.screen.height || geo.dpr !== 1) {
      throw new Error(`Screen/viewport invariant violated: ${JSON.stringify(geo)}`);
    }
    this.page = page;
  }
}
