import type { Size } from '../../events.ts';
import { readSecretFile } from '../../secrets.ts';
import type { CallOptions, ModelClient, ModelReply, NextInput, StructuredInput } from '../contract.ts';
import { buildUserText, systemPromptFor } from '../prompt.ts';
import { ProviderHttpError } from './http.ts';

type Usage = ModelReply['usage'];

/** A reply that was paid for but carries no usable answer. */
export class ModelOutputError extends Error {
  readonly usage: Usage;
  constructor(message: string, usage: Usage) {
    super(message);
    this.usage = usage;
  }
}
/** Cut off, empty or not JSON: worth asking again. */
export class MalformedReply extends ModelOutputError {}
/** The model declined; asking again will not help. */
export class ModelRefusal extends ModelOutputError {}

/** Anthropic's required per-call output limit: a full 30-step plan or a 15-criterion evaluation fits. */
export const MAX_OUTPUT_TOKENS = 8192;

export interface ProviderOptions {
  model: string;
  secretsDir?: string;
  fetchFn?: typeof fetch;
}

/** What a provider's HTTP reply boils down to, before the answer text is parsed. */
export interface Completion {
  text?: string;
  refusal?: string;
  truncated: boolean;
  usage: { input_tokens?: number; output_tokens?: number } | undefined;
}

/** Everything the raw-fetch providers share; subclasses build the request and read the reply. */
export abstract class ProviderClient implements ModelClient {
  readonly id: string;
  protected readonly key: string;
  private readonly keyName: string;
  protected readonly model: string;
  protected readonly fetchFn: typeof fetch;

  constructor(provider: string, keyName: string, opts: ProviderOptions) {
    this.model = opts.model;
    this.keyName = keyName;
    this.id = `${provider}/${opts.model}`;
    this.key = readSecretFile(keyName, opts.secretsDir).trim();
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  abstract imageSize(screen: Size): Size;
  protected abstract complete(input: StructuredInput, opts: CallOptions): Promise<Completion>;

  async structured(input: StructuredInput, opts: CallOptions = {}): Promise<ModelReply> {
    const {
      text,
      refusal,
      truncated,
      usage: u,
    } = await this.complete(input, opts).catch((err) => {
      if (!(err instanceof ProviderHttpError) || err.status !== 401) throw err;
      throw new Error(`The API key in secrets/${this.keyName} was rejected (${err.message})`, { cause: err });
    });
    const usage = { input_tokens: u?.input_tokens ?? 0, output_tokens: u?.output_tokens ?? 0 };
    if (refusal !== undefined) throw new ModelRefusal(`Model refusal: ${refusal.trim() || 'no reason given'}`, usage);
    if (truncated) throw new MalformedReply('Model reply was cut off at the output token limit', usage);
    if (!text) throw new MalformedReply('Model reply had no text', usage);
    try {
      return { raw: JSON.parse(text), usage };
    } catch (err) {
      throw new MalformedReply(`Model reply was not valid JSON: ${(err as Error).message}`, usage);
    }
  }

  /** One agent turn. A refusal ends the run as done/FAILED; an unusable reply is an invalid action. */
  async next(input: NextInput, opts: CallOptions = {}): Promise<ModelReply> {
    const parts: StructuredInput['parts'] = [];
    if (input.observation.screenshot) parts.push({ type: 'image', png: input.observation.screenshot.png });
    parts.push({ type: 'text', text: buildUserText(input) });
    const system = systemPromptFor(input.observation, input.plan);
    try {
      return await this.structured({ system, parts, schema: input.schema, name: 'agent_turn' }, opts);
    } catch (err) {
      if (err instanceof ModelRefusal) {
        return { raw: { action: { kind: 'done', status: 'FAILED', summary: err.message } }, usage: err.usage };
      }
      if (err instanceof MalformedReply) return { raw: null, error: err.message, usage: err.usage };
      throw err;
    }
  }
}
