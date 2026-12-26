import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { parseModelId, parseTestSpec, type TestSpec } from '../config.ts';
import { errorText } from '../http-util.ts';
import { isReservedSecret } from '../reserved-secrets.ts';

export const RUN_ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;

/** Model-API egress host (same mapping as scripts/run-test.sh, asserted by a test) and key file per provider. */
const PROVIDER_INFO = {
  anthropic: { host: 'api.anthropic.com', keyFile: 'ANTHROPIC_API_KEY' },
  openai: { host: 'api.openai.com', keyFile: 'OPENAI_API_KEY' },
  stub: { host: 'stub.invalid', keyFile: null },
} as const;
export type Provider = keyof typeof PROVIDER_INFO;
export const PROVIDERS = Object.keys(PROVIDER_INFO) as Provider[];

/** request.json: written by the control plane; only these fields matter to the runner. */
const RequestSchema = z.object({
  run_id: z.string().regex(RUN_ID_RE),
  model: z.string().min(1), // <provider>/<id>; the stub id is a path such as /run-input/stub/script.json
});

export interface RunRequest {
  runId: string;
  model: string;
  provider: Provider;
  secrets: string[]; // files of the secrets directory this run may read
  spec: TestSpec;
}

export class RequestError extends Error {}

/** The provider of a complete `<provider>/<model-id>`, or null. */
export function providerOf(model: string): Provider | null {
  try {
    return PROVIDERS.find((p) => p === parseModelId(model).provider) ?? null;
  } catch {
    return null;
  }
}

export const unknownModel = (model: string): string =>
  `unknown model provider or missing model id in '${model}' (expected ${PROVIDERS.join('|')}, then /<model-id>)`;

export const agentEgressHosts = (provider: Provider): string => PROVIDER_INFO[provider].host;

/**
 * §16.1: run_id must match RUN_ID_RE and the resolved directory must stay under
 * <dataDir>/requests. Returns null for anything else (caller answers 400).
 */
export function resolveRequestDir(dataDir: string, runId: string): string | null {
  if (!RUN_ID_RE.test(runId)) return null;
  const root = path.resolve(dataDir, 'requests');
  const dir = path.resolve(root, runId);
  if (dir !== path.join(root, runId) || !dir.startsWith(`${root}${path.sep}`)) return null;
  return dir;
}

/** Rejects anything but plain files and directories, and makes the tree readable by the containers' users. */
function sealTree(entry: string, name: string): void {
  const st = fs.lstatSync(entry);
  if (st.isDirectory()) {
    fs.chmodSync(entry, 0o755);
    for (const child of fs.readdirSync(entry)) sealTree(path.join(entry, child), name ? `${name}/${child}` : child);
  } else if (st.isFile()) fs.chmodSync(entry, 0o644);
  else throw new RequestError(`request directory may not contain links or special files (${name || 'the directory itself'})`);
}

/**
 * §16.1: copies the request (without control/) into the runner's private directory. The ui container can
 * write to the original at any time, so everything is validated and mounted from this copy only.
 */
export function snapshotRequest(dir: string, inputDir: string): void {
  let control: fs.Stats;
  try {
    control = fs.lstatSync(path.join(dir, 'control'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    if (!fs.existsSync(dir)) throw new RequestError('request directory does not exist');
    fs.mkdirSync(path.join(dir, 'control'));
    control = fs.lstatSync(path.join(dir, 'control'));
  }
  if (!control.isDirectory()) throw new RequestError('request directory may not contain links or special files (control)');
  fs.rmSync(inputDir, { recursive: true, force: true });
  try {
    // Links are copied as links, so sealTree sees (and refuses) them in the copy.
    fs.cpSync(dir, inputDir, { recursive: true, verbatimSymlinks: true, filter: (src) => src !== path.join(dir, 'control') });
  } catch (err) {
    throw new RequestError(`request directory could not be copied: ${errorText(err)}`);
  }
  sealTree(inputDir, '');
}

function readJson(dir: string, file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, file), 'utf8');
  } catch {
    throw new RequestError(`request directory is missing ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new RequestError(`${file} is not valid JSON`);
  }
}

/** Validates the request dir contents (§16.1). Throws RequestError → HTTP 400. */
export function loadRunRequest(dir: string, runId: string, secretsDir: string): RunRequest {
  const parsed = RequestSchema.safeParse(readJson(dir, 'request.json'));
  if (!parsed.success) throw new RequestError(`invalid request.json: ${errorText(parsed.error)}`);
  if (parsed.data.run_id !== runId) throw new RequestError('request.json run_id does not match the URL');
  const provider = providerOf(parsed.data.model);
  if (!provider) throw new RequestError(unknownModel(parsed.data.model));
  const rawSpec = readJson(dir, 'spec.json');
  let spec: TestSpec;
  try {
    spec = parseTestSpec(rawSpec);
  } catch (err) {
    throw new RequestError(`invalid spec.json: ${errorText(err, rawSpec)}`);
  }
  const secrets = Object.keys(spec.secrets ?? {});
  for (const name of secrets) {
    if (!/^[A-Za-z0-9_]+$/.test(name)) throw new RequestError(`invalid secret name '${name}'`);
    if (isReservedSecret(name)) throw new RequestError(`${name} is a platform key and cannot be used as a run credential`);
  }
  const { keyFile } = PROVIDER_INFO[provider];
  if (keyFile) secrets.push(keyFile);
  for (const name of secrets) {
    if (!fs.statSync(path.join(secretsDir, name), { throwIfNoEntry: false })?.isFile()) {
      throw new RequestError(`the run needs ${name}, which is not in the secrets directory`);
    }
  }
  return { runId, model: parsed.data.model, provider, secrets, spec };
}
