import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import * as z from 'zod';
import { stubScriptProblem } from '../agent/stub-script.ts';
import { parseTestSpec, type TestSpec, type TestSpecInput } from '../config.ts';
import { errorText, formatZodError, readBody } from '../http-util.ts';
import { isReservedSecret } from '../reserved-secrets.ts';
import { providerOf, unknownModel } from '../runner/request.ts';
import { parseMultipart, type UploadedFile } from './multipart.ts';

export class FormError extends Error {}

const MAX_UPLOAD_FILES = 20; // §16.2
const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024; // §16.2
const MULTIPART_CAP = MAX_UPLOAD_FILES * MAX_UPLOAD_FILE_BYTES + 128 * 1024; // + framing slack

const CredentialSchema = z.strictObject({
  name: z.string(),
  input_types: z.array(z.string()),
  origins: z.array(z.string()).optional(),
});

/** The new-run form (§16.2), as decoded from JSON or multipart fields. */
const RunFormSchema = z.object({
  title: z.string().optional(),
  instructions: z.string(),
  start_url: z.string(),
  model: z.string(), // '<provider>/<id>', 'stub', or 'stub/<label>'
  allowed_origins: z.array(z.string()).optional(), // in addition to the start origin
  allowed_hosts: z.array(z.string()).optional(),
  credentials: z.array(CredentialSchema).optional(),
  budgets: z
    .strictObject({ max_steps: z.number().optional(), timeout_s: z.number().optional(), max_model_tokens: z.number().optional() })
    .optional(),
  review_plan: z.boolean().optional(),
  approval_timeout_s: z.number().optional(),
  network: z.enum(['full', 'limited', 'offline']).optional(), // §15.1 browser egress preset (default 'limited')
  assets: z.array(z.string()).optional(),
  stub_script: z.unknown().optional(), // stub provider: script object (or JSON text) written to stub/script.json
});
export type RunForm = z.infer<typeof RunFormSchema>;

const BUDGET_FIELDS = ['max_steps', 'timeout_s', 'max_model_tokens']; // accepted at the top level too
const FIELDS = [...Object.keys(RunFormSchema.shape), ...BUDGET_FIELDS];

/** Free text: taken as typed, never parsed (a title may be `404`). */
const textField = (v: unknown): unknown => (v === null || v === '' ? undefined : v);

/** Structured fields arrive as JSON text (multipart) or native values (JSON body). */
const jsonField = (v: unknown): unknown => {
  if (v === null) return undefined;
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (t === '') return undefined;
  try {
    return JSON.parse(t) ?? undefined;
  } catch {
    return t;
  }
};

/** A list: native array, JSON array text, or comma-separated text. */
const listField = (v: unknown): unknown => {
  if (typeof v !== 'string') return v ?? undefined;
  if (v.trim().startsWith('[')) return jsonField(v);
  const items = v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
};

export function formFromBody(fields: Record<string, unknown>, uploads: string[] = []): RunForm {
  const unknown = Object.keys(fields).filter((k) => !FIELDS.includes(k));
  if (unknown.length)
    throw new FormError(`unknown field ${unknown.map((k) => `'${k.slice(0, 50)}'`).join(', ')} (known: ${FIELDS.join(', ')})`);
  const budgets = jsonField(fields.budgets) ?? {};
  const isObject = typeof budgets === 'object' && !Array.isArray(budgets);
  const nested = isObject ? Object.fromEntries(Object.entries(budgets).map(([k, v]) => [k, jsonField(v)])) : {};
  const top = Object.fromEntries(BUDGET_FIELDS.map((k) => [k, jsonField(fields[k])]).filter(([, v]) => v !== undefined));
  const declared = listField(fields.assets) ?? [];
  const missing = Array.isArray(declared) ? declared.filter((a) => !uploads.includes(String(a))) : [];
  if (missing.length)
    throw new FormError(
      `no file was uploaded for asset ${missing.map((a) => `'${String(a)}'`).join(', ')} (send it as multipart/form-data)`,
    );
  const raw = {
    title: textField(fields.title),
    instructions: textField(fields.instructions) ?? '',
    start_url: textField(fields.start_url) ?? '',
    model: textField(fields.model) ?? '',
    allowed_origins: listField(fields.allowed_origins),
    allowed_hosts: listField(fields.allowed_hosts),
    credentials: jsonField(fields.credentials),
    budgets: isObject ? { ...nested, ...top } : budgets,
    review_plan: jsonField(fields.review_plan),
    approval_timeout_s: jsonField(fields.approval_timeout_s),
    network: textField(fields.network),
    assets: Array.isArray(declared) ? [...new Set([...declared, ...uploads])] : declared,
    stub_script: jsonField(fields.stub_script),
  };
  const parsed = RunFormSchema.safeParse(raw);
  if (!parsed.success) throw new FormError(formatZodError(parsed.error));
  return parsed.data;
}

export async function parseRunForm(req: IncomingMessage): Promise<{ form: RunForm; files: UploadedFile[] }> {
  const ct = String(req.headers['content-type'] ?? '');
  if (ct.split(';')[0].trim().toLowerCase() === 'multipart/form-data') {
    const body = await readBody(req, MULTIPART_CAP);
    const { fields, files } = parseMultipart(body, ct, { maxFiles: MAX_UPLOAD_FILES, maxFileBytes: MAX_UPLOAD_FILE_BYTES });
    const names = files.map((f) => f.filename);
    return { form: formFromBody(fields, names), files };
  }
  const body = parseJsonBody(await readBody(req));
  return { form: formFromBody(body), files: [] };
}

/** A JSON object body; empty means {}. */
export function parseJsonBody(body: Buffer): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(body.toString('utf8') || '{}');
  } catch {
    throw new FormError('invalid JSON body');
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new FormError('the body must be a JSON object');
  return v as Record<string, unknown>;
}

/** §16.2: upload names are sanitised to [A-Za-z0-9._-]; null means unusable. */
export function sanitizeFilename(name: string): string | null {
  const base = (name.replace(/\\/g, '/').split('/').pop() ?? '').trim();
  const clean = base.replace(/[^A-Za-z0-9._-]/g, '_');
  if (clean === '' || /^\.+$/.test(clean)) return null;
  return clean;
}

/** §16.1 run_id shape: <yyyymmdd>-<hhmmss>-<4 hex>. */
export function newRunId(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
  const clock = `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  return `${day}-${clock}-${crypto.randomBytes(2).toString('hex')}`;
}

const DEFAULT_STUB_SCRIPT = { turns: [{ action: { kind: 'done', status: 'PASSED', summary: 'no stub script supplied' } }] };

/** Resolves the AGENT_MODEL value the runner/orchestrator will see. */
export function resolveModel(form: RunForm): string {
  const m = (form.model ?? '').trim();
  if (!m) throw new FormError('model is required');
  if (isStubModel(m)) return 'stub//run-input/stub/script.json';
  if (!providerOf(m)) throw new FormError(unknownModel(m));
  return m;
}

/** 'stub' or 'stub/<label>': the form's names for the stub provider. */
const isStubModel = (model: string): boolean => /^\s*stub(\/|\s*$)/.test(model);

/** Stub script text for stub/script.json in the request dir (null for real providers). */
export function stubScriptText(form: RunForm): string | null {
  if (!isStubModel(form.model ?? '')) return null;
  const s = form.stub_script;
  if (s === undefined || s === null || s === '') return `${JSON.stringify(DEFAULT_STUB_SCRIPT)}\n`;
  let script = s;
  if (typeof s === 'string') {
    try {
      script = JSON.parse(s);
    } catch {
      throw new FormError('stub_script is not valid JSON');
    }
  }
  const problem = stubScriptProblem(script);
  if (problem) throw new FormError(`stub_script: ${problem}`);
  return `${JSON.stringify(script)}\n`;
}

/**
 * §16.2 form → spec.json: title→name, instructions→goal, credentials→secret bindings
 * (origins default to the start origin), extra hosts→allowed_hosts, budgets, review_plan,
 * assets. The start origin is always allowed; extra origins add to it. Validated with the TestSpec zod.
 */
export function buildSpec(form: RunForm): TestSpec {
  const instructions = (form.instructions ?? '').trim();
  if (!instructions) throw new FormError('instructions are required');
  const start = URL.canParse(form.start_url) ? new URL(form.start_url) : null;
  if (!start || !/^https?:$/.test(start.protocol)) throw new FormError('start_url must be an http(s) URL');
  // The URL is stored and shown in reports, so a password in it would be too.
  if (start.username || start.password) throw new FormError('start_url must not contain a user name or password; use credentials instead');
  const startOrigin = start.origin;

  const secrets: Record<string, { origins: string[]; input_types: string[] }> = {};
  for (const c of form.credentials ?? []) {
    if (!/^[A-Za-z0-9_]+$/.test(c.name)) throw new FormError(`invalid credential name '${c.name}'`);
    if (isReservedSecret(c.name)) throw new FormError(`'${c.name}' is a platform key and cannot be used as a credential`);
    if (c.input_types.length === 0 || c.input_types.some((t) => !t)) {
      throw new FormError(`credential '${c.name}' needs a non-empty input_types list`);
    }
    secrets[c.name] = { origins: c.origins?.length ? c.origins : [startOrigin], input_types: c.input_types };
  }

  const assets: string[] = [];
  for (const a of form.assets ?? []) {
    if (sanitizeFilename(a) !== a) throw new FormError(`invalid asset name '${a}'`);
    if (!assets.includes(a)) assets.push(a);
  }

  const raw: TestSpecInput & Record<string, unknown> = {
    name: (form.title ?? '').trim().slice(0, 80) || 'run',
    goal: instructions,
    start_url: form.start_url,
    allowed_origins: [...new Set([startOrigin, ...(form.allowed_origins ?? []).map((o) => o.replace(/\/$/, ''))])],
  };
  const title = (form.title ?? '').trim().slice(0, 80);
  if (title) raw.title = title;
  if (form.allowed_hosts?.length) raw.allowed_hosts = form.allowed_hosts;
  if (Object.keys(secrets).length > 0) raw.secrets = secrets;
  if (assets.length > 0) raw.assets = assets;
  if (form.review_plan) raw.review_plan = true;
  if (form.approval_timeout_s !== undefined) raw.approval_timeout_s = form.approval_timeout_s;
  if (form.network !== undefined) raw.network = form.network;
  if (form.budgets?.max_steps !== undefined) raw.max_steps = form.budgets.max_steps;
  if (form.budgets?.timeout_s !== undefined) raw.timeout_s = form.budgets.timeout_s;
  if (form.budgets?.max_model_tokens !== undefined) raw.max_model_tokens = form.budgets.max_model_tokens;

  try {
    return parseTestSpec(raw);
  } catch (err) {
    throw new FormError(`invalid run parameters: ${errorText(err, raw)}`);
  }
}
