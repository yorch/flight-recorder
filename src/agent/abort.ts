/** The control plane asked for the run to stop (`/control/cancel`, or SIGTERM from `docker compose down`). */
export class RunCancelled extends Error {
  constructor(message = 'Run cancelled') {
    super(message);
  }
}

const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout fires at once beyond this

/** A signal that aborts with `reason()` after `ms`. The timer never keeps the process alive. */
export function abortAfter(ms: number, reason: () => Error): AbortSignal {
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(reason()), Math.min(MAX_TIMER_MS, Math.max(0, ms))).unref();
  return ctl.signal;
}

/**
 * Settles with `work`, or rejects with the signal's reason as soon as it aborts. The abandoned work
 * keeps running (Playwright calls on a hung page cannot be interrupted); its late failure is ignored.
 */
export async function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([aborted, work]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    work.catch(() => {});
  }
}

/** Polls `reason` and aborts `ctl` with RunCancelled(reason) once there is one. Returns the stop function. */
export function watchCancel(ctl: AbortController, reason: () => string | null, intervalMs = 500): () => void {
  const timer = setInterval(() => {
    const why = reason();
    if (why === null) return;
    clearInterval(timer);
    ctl.abort(new RunCancelled(why));
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
