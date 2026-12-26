import type { TestSpec } from '../config.ts';
import type { Size, Status } from '../events.ts';

export interface Observation {
  step_id: string;
  url: string;
  title: string;
  screenshot?: { png: Buffer } & Size;
  aria_snapshot?: string;
  dialog?: { type: 'alert' | 'confirm' | 'prompt'; message: string; default_value: string };
}

export interface StepRecord {
  step_id: string;
  action?: import('./actions.ts').AgentAction;
  result: Status;
  error?: string;
}

export interface ModelReply {
  raw: unknown;
  /** Set when the reply was unusable (cut off, not JSON); raw is then null. */
  error?: string;
  usage: { input_tokens: number; output_tokens: number };
}

/** A harness-executed assert_* action (§6.4); see provesCriterion() for which ones count as proof. */
export interface AssertionRecord {
  step_id: string;
  label: string;
  criterion: string | null;
  passed: boolean;
  kind: 'visible' | 'text' | 'url' | 'visual';
}

/** One structured-output call: a system prompt, ordered content parts, and a JSON schema. */
export interface StructuredInput {
  system: string;
  parts: ({ type: 'text'; text: string } | { type: 'image'; png: Buffer })[];
  schema: object;
  name: string; // strict schema name (used by OpenAI)
}

export interface NextInput {
  spec: TestSpec;
  observation: Observation;
  history: StepRecord[];
  schema: object;
  plan?: import('./plan.ts').Plan;
  planStatus?: Record<string, string>;
}

export interface CallOptions {
  /** Cancels the request and its retry waits; the call rejects with the signal's reason. */
  signal?: AbortSignal;
}

export interface ModelClient {
  readonly id: string;
  imageSize(screen: Size): Size;
  structured(input: StructuredInput, opts?: CallOptions): Promise<ModelReply>;
  next(input: NextInput, opts?: CallOptions): Promise<ModelReply>;
}
