// Shapes shared by the harness, the report and the console. Types only: the UI bundle imports this file.

/** One `spec.expect` entry as checked on the final page state; `error` says what was seen instead. */
export interface ExpectResult {
  check: string;
  passed: boolean;
  error: string | null;
}

export interface DeniedHost {
  host: string;
  count: number;
  /** Chrome's own traffic (updates, sign-in, suggestions), not something a page asked for. */
  background?: true;
}

export interface EgressSummary {
  allowed: number;
  denied: DeniedHost[];
}
