import { fmtBytes } from './status.ts';

// Pure model of the new-run form (§16.3): state, client-side checks and the multipart body.

export const INPUT_TYPES = ['password', 'email', 'text'] as const;
export type NetworkPreset = 'limited' | 'full' | 'offline';

export interface RunFormState {
  title: string;
  instructions: string;
  startUrl: string;
  model: string;
  /** Selected credentials: secret name → input types it may fill. */
  creds: Record<string, string[]>;
  hosts: string;
  origins: string;
  maxSteps: string;
  timeoutS: string;
  network: NetworkPreset;
  reviewPlan: boolean;
  stubScript: string;
}

export const emptyForm = (): RunFormState => ({
  title: '',
  instructions: '',
  startUrl: '',
  model: '',
  creds: {},
  hosts: '',
  origins: '',
  maxSteps: '',
  timeoutS: '',
  network: 'limited',
  reviewPlan: false,
  stubScript: '',
});

/** True once anything differs from the empty form; the automatic model choice does not count. */
export const isDirty = (f: RunFormState): boolean => JSON.stringify({ ...f, model: '' }) !== JSON.stringify(emptyForm());

export const isStub = (model: string): boolean => model === 'stub' || model.startsWith('stub/');
export const splitList = (s: string): string[] =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export function originOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
}

// Same limits as the server (§16.2) and the same address rules as src/config.ts, which
// cannot be imported here (it reads files). The server stays the authority.
export const MAX_FILES = 20;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const HOST = String.raw`(\*\.)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*`;
const HOST_RE = new RegExp(`^${HOST}(:[0-9]{1,5})?$`);
const ORIGIN_RE = new RegExp(`^https?://${HOST}(:[0-9]{1,5})?/?$`);
const portOk = (s: string): boolean => {
  const port = /:(\d+)\/?$/.exec(s)?.[1];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65535);
};

function startUrlProblem(url: string): string | null {
  const origin = originOf(url);
  if (!origin || !portOk(origin)) return 'Enter a full start URL, such as https://app.example/login.';
  const { username, password } = new URL(url);
  return username || password ? 'Remove the user name and password from the start URL. Use credentials to let the agent sign in.' : null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function stubProblem(text: string): string | null {
  let script: unknown;
  try {
    script = JSON.parse(text);
  } catch {
    return 'Stub script must be valid JSON.';
  }
  const turns = isObject(script) ? script.turns : null;
  if (!Array.isArray(turns)) return 'Stub script must be an object with a “turns” list, such as {"turns":[{"action":{"kind":"done",…}}]}.';
  const bad = turns.findIndex((t) => !(isObject(t) && isObject(t.action) && typeof t.action.kind === 'string'));
  return bad < 0 ? null : `Turn ${bad + 1} of the stub script needs an “action” with a “kind”.`;
}

/** Problems with the chosen files, as sentences. */
export function fileProblems(files: readonly { name: string; size: number }[]): string[] {
  const out = files
    .filter((f) => f.size > MAX_FILE_BYTES)
    .map((f) => `${f.name} is ${fmtBytes(f.size)}; the limit is ${fmtBytes(MAX_FILE_BYTES)} per file.`);
  if (files.length > MAX_FILES) out.push(`${files.length} files selected; the limit is ${MAX_FILES}.`);
  return out;
}

/** Field ids in form order, so the first invalid one can take the focus. */
export const FIELDS = [
  'f-instructions',
  'f-start',
  'f-model',
  'f-stub',
  'f-hosts',
  'f-origins',
  'f-steps',
  'f-timeout',
  'f-assets',
] as const;
export type FieldErrors = Partial<Record<(typeof FIELDS)[number], string>>;

/** `lost`: names of files a restored draft had; they must be selected again or dismissed. */
export function validateForm(f: RunFormState, files: readonly { name: string; size: number }[], lost: readonly string[] = []): FieldErrors {
  const e: FieldErrors = {};
  if (!f.instructions.trim()) e['f-instructions'] = 'Describe the test goal before starting a run.';
  const badStart = startUrlProblem(f.startUrl);
  if (badStart) e['f-start'] = badStart;
  if (!f.model) e['f-model'] = 'Choose a model.';
  if (isStub(f.model) && f.stubScript.trim()) {
    const badStub = stubProblem(f.stubScript);
    if (badStub) e['f-stub'] = badStub;
  }
  const badHost = splitList(f.hosts).find((h) => !HOST_RE.test(h) || !portOk(h));
  if (badHost) e['f-hosts'] = `“${badHost}” is not a host. Use a name with an optional port (1–65535), such as cdn.example:443.`;
  const badOrigin = splitList(f.origins).find((o) => !ORIGIN_RE.test(o) || !portOk(o));
  if (badOrigin)
    e['f-origins'] =
      `“${badOrigin}” is not an origin. Include the scheme and no path, such as https://sso.example; a port must be 1–65535.`;
  if (f.maxSteps.trim() && !(Number.isInteger(Number(f.maxSteps)) && Number(f.maxSteps) > 0))
    e['f-steps'] = 'Max steps must be a whole number above 0.';
  if (f.timeoutS.trim() && !(Number(f.timeoutS) > 0)) e['f-timeout'] = 'Timeout must be a number of seconds above 0.';
  const files_ = fileProblems(files);
  if (lost.length) files_.unshift(`Select these files again or remove them: ${lost.join(', ')}.`);
  if (files_.length) e['f-assets'] = files_.join(' ');
  return e;
}

export function toFormData(f: RunFormState, creds: Record<string, string[]>, files: readonly File[]): FormData {
  const fd = new FormData();
  const opt = (k: string, v: string) => v.trim() && fd.set(k, v.trim());
  opt('title', f.title);
  fd.set('instructions', f.instructions);
  fd.set('start_url', f.startUrl.trim());
  fd.set('model', f.model);
  opt('allowed_hosts', f.hosts);
  opt('allowed_origins', f.origins);
  opt('max_steps', f.maxSteps);
  opt('timeout_s', f.timeoutS);
  if (f.reviewPlan) fd.set('review_plan', 'true');
  fd.set('network', f.network);
  const chosen = Object.entries(creds).map(([name, input_types]) => ({ name, input_types }));
  if (chosen.length) fd.set('credentials', JSON.stringify(chosen));
  if (isStub(f.model) && f.stubScript.trim()) fd.set('stub_script', f.stubScript);
  for (const file of files) fd.append('assets', file, file.name);
  return fd;
}
