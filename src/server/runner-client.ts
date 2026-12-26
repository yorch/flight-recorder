/** One run as the runner reports it (§16.1). `error` and `log_tail` only come with the single-run response. */
export interface RunnerRun {
  run_id?: string;
  state: string; // queued | starting | running | exited | cancelled
  exit_code?: number | null;
  error?: string | null;
  log_tail?: string | null;
  created_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
}

export interface RunnerClient {
  create(runId: string): Promise<{ state: string }>;
  cancel(runId: string): Promise<{ state: string }>;
  /** null: the runner answered and does not know the run. Throws when it cannot be reached. */
  status(runId: string): Promise<RunnerRun | null>;
  /** Every run the runner knows. Throws when it cannot be reached. */
  list(): Promise<RunnerRun[]>;
}

/** `httpStatus` null: no answer. `delivered` false: the request certainly never reached the runner. */
export class RunnerError extends Error {
  readonly httpStatus: number | null;
  readonly delivered: boolean;
  constructor(message: string, httpStatus: number | null, delivered = true) {
    super(message);
    this.httpStatus = httpStatus;
    this.delivered = delivered;
  }
}

const NOT_DELIVERED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** `token` is read per call: the runner may generate it after the console has started. */
export function httpRunnerClient(baseUrl: string, token: () => string, timeoutMs = 5000): RunnerClient {
  const call = async (method: string, p: string, body?: unknown): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetch(`${baseUrl}${p}`, {
        method,
        headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as { name?: string; code?: string; cause?: { code?: string } };
      if (e.name === 'TimeoutError') throw new RunnerError(`the runner did not answer within ${timeoutMs / 1000} s`, null);
      const code = e.cause?.code ?? e.code ?? '';
      const undelivered = NOT_DELIVERED.has(code) || code === 'ConnectionRefused'; // the latter is bun's name
      throw new RunnerError(`the runner is not reachable at ${baseUrl}${code ? ` (${code})` : ''}`, null, !undelivered);
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new RunnerError(json.error ?? `the runner answered ${res.status}`, res.status);
    return json;
  };
  const state = (v: unknown): { state: string } => ({ state: (v as { state?: string }).state ?? 'unknown' });
  return {
    create: async (runId) => state(await call('POST', '/runs', { run_id: runId })),
    cancel: async (runId) => state(await call('POST', `/runs/${runId}/cancel`)),
    status: async (runId) => {
      try {
        return (await call('GET', `/runs/${runId}`)) as RunnerRun;
      } catch (err) {
        if (err instanceof RunnerError && err.httpStatus === 404) return null;
        throw err;
      }
    },
    list: async () => {
      const { runs } = (await call('GET', '/runs')) as { runs?: RunnerRun[] };
      if (!Array.isArray(runs)) throw new RunnerError('the runner returned no run list', 200);
      return runs;
    },
  };
}
