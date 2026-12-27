import fs from 'node:fs';
import * as z from 'zod';
import { errorText } from './http-util.ts';
import { isReservedSecret } from './reserved-secrets.ts';

// The same rules gen-squid-conf enforces (§2.4): an invalid spec fails fast here too.
const ORIGIN_RE = /^(https?):\/\/([^/:]+)(:([0-9]+))?\/?$/;
const HOST_RE = /^(\*\.)?[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;
const HOST_PART_RE = /^(\*\.)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/;
const isValidPort = (p: string | undefined): boolean => p === undefined || (Number(p) >= 1 && Number(p) <= 65535);

const isValidOrigin = (o: string): boolean => {
  const m = ORIGIN_RE.exec(o);
  if (!m) return false;
  return HOST_PART_RE.test(m[2]) && isValidPort(m[4]);
};

const isValidHostEntry = (h: string): boolean => {
  if (!HOST_RE.test(h)) return false;
  const [host, port] = h.split(':');
  return HOST_PART_RE.test(host) && isValidPort(port);
};

const isRegex = (s: string): boolean => {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
};

/** An http(s) origin in the exact form location.origin reports ("https://A.test:443/" -> "https://a.test"). */
const origin = (error: string) =>
  z
    .string()
    .refine((o) => isValidOrigin(o) && URL.canParse(o), { error })
    .overwrite((o) => (URL.canParse(o) ? new URL(o).origin : o));

export const SecretBindingSchema = z.strictObject({
  origins: z.array(origin('invalid secret origin (use scheme://host[:port])')).min(1),
  input_types: z.array(z.string().min(1)).min(1),
});
export type SecretBinding = z.infer<typeof SecretBindingSchema>;

const secretName = z
  .string()
  .regex(/^[A-Za-z0-9_]+$/, { error: 'secret names use only letters, digits and _' })
  .refine((n) => !isReservedSecret(n), { error: 'this is a platform key and may not be used by a run' });

export const ExpectationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('visible'), role: z.string().min(1), name: z.string() }),
  z.strictObject({ kind: z.literal('text'), role: z.string().min(1), name: z.string(), contains: z.string().min(1) }),
  z.strictObject({ kind: z.literal('url'), matches: z.string().min(1).refine(isRegex, { error: 'not a valid regular expression' }) }),
]);
export type Expectation = z.infer<typeof ExpectationSchema>;

export const TestSpecSchema = z.strictObject({
  name: z.string().min(1),
  title: z.string().min(1).max(80).optional(),
  start_url: z.string().min(1),
  goal: z.string(),
  allowed_origins: z.array(origin('invalid allowed_origins entry')).min(1).optional(),
  allowed_hosts: z
    .array(z.string().refine(isValidHostEntry, { error: 'invalid allowed_hosts entry (use host or host:port, port 1-65535)' }))
    .optional(),
  expect: z.array(ExpectationSchema).min(1).optional(),
  secrets: z.record(secretName, SecretBindingSchema).optional(),
  assets: z.array(z.string().min(1)).max(20).optional(),
  review_plan: z.boolean().optional(),
  approval_timeout_s: z.number().positive().optional(),
  network: z.enum(['full', 'limited', 'offline']).optional(),
  max_steps: z.number().int().positive().optional(),
  timeout_s: z.number().positive().optional(),
  max_model_tokens: z.number().int().positive().optional(),
});
export type TestSpecInput = z.infer<typeof TestSpecSchema>;
export type TestSpec = TestSpecInput & { allowed_origins: string[] };

export function parseTestSpec(json: unknown): TestSpec {
  const spec = TestSpecSchema.parse(json);
  if (spec.allowed_origins) return spec as TestSpec;
  try {
    return { ...spec, allowed_origins: [new URL(spec.start_url).origin] };
  } catch {
    throw new Error('allowed_origins is required when start_url has no valid origin');
  }
}

export function loadTestSpec(file: string): TestSpec {
  let json: unknown;
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parseTestSpec(json);
  } catch (err) {
    throw new Error(`Invalid TestSpec ${file}: ${errorText(err, json)}`);
  }
}

/** Exact origin match (scheme://host[:port]); only http/https URLs can match. */
export function isAllowedOrigin(url: string, spec: TestSpec): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return spec.allowed_origins.some((o) => {
    try {
      return new URL(o).origin === parsed.origin;
    } catch {
      return false;
    }
  });
}

export interface Config {
  runId: string;
  testFile: string;
  agentModel: string;
  provider: string;
  model: string;
  cdpUrl: string;
  artifactRoot: string;
  display: string;
  screen: { width: number; height: number };
}

/** AGENT_MODEL is <provider>/<model-id>; for stubs the id is a script path. */
export function parseModelId(id: string): { provider: string; model: string } {
  const slash = id.indexOf('/');
  if (slash <= 0 || slash === id.length - 1) throw new Error(`the model must be <provider>/<model-id>, got '${id}'`);
  return { provider: id.slice(0, slash), model: id.slice(slash + 1) };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const need = (k: string): string => {
    const v = env[k];
    if (!v) throw new Error(`Missing required env ${k}`);
    return v;
  };
  const agentModel = need('AGENT_MODEL');
  return {
    runId: need('RUN_ID'),
    testFile: need('TEST_FILE'),
    agentModel,
    ...parseModelId(agentModel),
    cdpUrl: env.CDP_URL ?? 'http://127.0.0.1:9222',
    artifactRoot: env.ARTIFACT_ROOT ?? '/artifacts',
    display: env.DISPLAY ?? ':99',
    screen: {
      width: Number(env.SCREEN_WIDTH ?? 1920),
      height: Number(env.SCREEN_HEIGHT ?? 1080),
    },
  };
}
