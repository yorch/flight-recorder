import { abortAfter } from './abort.ts';

export class BudgetExceeded extends Error {}

export type TokenUsage = { input_tokens: number; output_tokens: number };

export class Budget {
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly now: () => number;
  private startMs: number;
  private pausedAt: number | null = null;
  private inTokens = 0;
  private outTokens = 0;

  constructor(opts: { timeout_s?: number; max_model_tokens?: number; now?: () => number }) {
    this.timeoutMs = (opts.timeout_s ?? 600) * 1000;
    this.maxTokens = opts.max_model_tokens ?? 500_000;
    this.now = opts.now ?? (() => Date.now());
    this.startMs = this.now();
  }

  /** Stops the wall clock while a human decides on the plan (§6.1). */
  pause(): void {
    this.pausedAt ??= this.now();
  }

  resume(): void {
    if (this.pausedAt === null) return;
    this.startMs += this.now() - this.pausedAt;
    this.pausedAt = null;
  }

  private get elapsedMs(): number {
    return (this.pausedAt ?? this.now()) - this.startMs;
  }

  private timeoutError(): BudgetExceeded {
    return new BudgetExceeded(`timeout_s exceeded: the run used its ${this.timeoutMs / 1000}s wall-clock budget`);
  }

  check(): void {
    if (this.elapsedMs > this.timeoutMs) throw this.timeoutError();
    if (this.totalTokens > this.maxTokens) {
      throw new BudgetExceeded(`max_model_tokens exceeded: ${this.totalTokens} > ${this.maxTokens}`);
    }
  }

  /** Aborts with BudgetExceeded when the remaining wall clock runs out, for work check() cannot interrupt. */
  deadline(): AbortSignal {
    return abortAfter(this.timeoutMs - this.elapsedMs, () => this.timeoutError());
  }

  addTokens(usage: TokenUsage): void {
    this.inTokens += usage.input_tokens;
    this.outTokens += usage.output_tokens;
  }

  get totalTokens(): number {
    return this.inTokens + this.outTokens;
  }

  get usage(): { input: number; output: number } {
    return { input: this.inTokens, output: this.outTokens };
  }
}
