import type { Size } from '../../events.ts';
import type { CallOptions, StructuredInput } from '../contract.ts';
import { type Completion, ProviderClient, type ProviderOptions } from './client.ts';
import { postJson } from './http.ts';

const MAX_DIM = 6000;
const MAX_PATCHES = 10_000;
const PATCH = 32;

const countPatches = (w: number, h: number) => Math.ceil(w / PATCH) * Math.ceil(h / PATCH);

/** Conservative limits for detail:'original' (decision 3): 6000px max dim, 10k 32px patches. */
export function imageSizeOpenAI(width: number, height: number): Size {
  if (width <= MAX_DIM && height <= MAX_DIM && countPatches(width, height) <= MAX_PATCHES) {
    return { width, height };
  }
  let w = width;
  let h = height;
  const edgeScale = Math.min(1, MAX_DIM / Math.max(w, h));
  w = Math.floor(w * edgeScale);
  h = Math.floor(h * edgeScale);
  if (countPatches(w, h) > MAX_PATCHES) {
    const s = Math.sqrt((PATCH * PATCH * MAX_PATCHES) / (w * h));
    w = Math.floor(w * s);
    h = Math.floor(h * s);
    while (countPatches(w, h) > MAX_PATCHES && (w > 1 || h > 1)) {
      if (w >= h) w -= 1;
      else h -= 1;
    }
  }
  return { width: Math.max(1, w), height: Math.max(1, h) };
}

interface OpenAIResponse {
  output?: { type?: string; content?: { type: string; text?: string; refusal?: string }[] }[];
  output_text?: string;
  status?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export class OpenAIClient extends ProviderClient {
  constructor(opts: ProviderOptions) {
    super('openai', 'OPENAI_API_KEY', opts);
  }

  imageSize(screen: Size): Size {
    return imageSizeOpenAI(screen.width, screen.height);
  }

  protected async complete(input: StructuredInput, opts: CallOptions): Promise<Completion> {
    const content: unknown[] = input.parts.map((p) =>
      p.type === 'image'
        ? { type: 'input_image', image_url: `data:image/png;base64,${p.png.toString('base64')}`, detail: 'original' }
        : { type: 'input_text', text: p.text },
    );
    const body = {
      model: this.model,
      instructions: input.system,
      input: [{ role: 'user', content }],
      text: { format: { type: 'json_schema', name: input.name, schema: input.schema, strict: true } },
    };
    const data = await postJson<OpenAIResponse>(
      this.fetchFn,
      'https://api.openai.com/v1/responses',
      { Authorization: `Bearer ${this.key}` },
      body,
      { signal: opts.signal },
    );
    const parts = (data.output ?? []).flatMap((item) => item.content ?? []);
    const refusal = parts.find((c) => c.type === 'refusal');
    return {
      text: parts.find((c) => c.type === 'output_text' && c.text)?.text ?? data.output_text,
      refusal: refusal && (refusal.refusal ?? ''),
      truncated: data.status === 'incomplete',
      usage: data.usage,
    };
  }
}
