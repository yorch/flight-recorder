import fs from 'node:fs';
import path from 'node:path';
import type { TestSpec } from './config.ts';
import { isReservedSecret } from './reserved-secrets.ts';

export class SecretBindingError extends Error {}

const registry = new Map<string, string>();
const PLACEHOLDER = /\{\{secret:([A-Za-z0-9_]+)\}\}/g;

/** Every encoding of every loaded value -> its placeholder, plus one matcher that prefers the longest. */
let variants = new Map<string, string>();
let matcher: RegExp | null = null;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lowerHex = (s: string) => s.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase());

/** The forms a value takes in URLs, form bodies and JSON/YAML text. */
function encodings(value: string): string[] {
  const v = value.toWellFormed(); // encodeURIComponent throws on lone surrogates
  const percent = [encodeURIComponent(v), encodeURI(v), new URLSearchParams({ v }).toString().slice(2)];
  return [value, ...percent, ...percent.map(lowerHex), JSON.stringify(value).slice(1, -1)];
}

function rebuildMatcher(): void {
  variants = new Map();
  for (const [name, value] of registry) {
    if (value) for (const form of encodings(value)) if (!variants.has(form)) variants.set(form, `{{secret:${name}}}`);
  }
  const forms = [...variants.keys()].sort((a, b) => b.length - a.length).map(escapeRegex);
  matcher = forms.length ? new RegExp(forms.join('|'), 'g') : null;
}

/** A secret file's text. An unusable one is a set-up mistake, so the message says what to do on the host. */
export function readSecretFile(name: string, dir = process.env.SECRETS_DIR ?? '/run/secrets'): string {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, name), 'utf8');
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT') throw new Error(`secrets/${name} is missing: put the value in that file`);
    if (code === 'EACCES') {
      const uid = process.getuid?.();
      throw new Error(`secrets/${name} is not readable by the run container's user (uid ${uid}): see "Linux" in README.md`);
    }
    throw err;
  }
  if (!text.trim()) throw new Error(`secrets/${name} is empty`);
  return text;
}

/** Loads /run/secrets/<NAME> values (dir configurable via env SECRETS_DIR) into the process registry. */
export function loadSecrets(names: string[], dir = process.env.SECRETS_DIR ?? '/run/secrets'): Map<string, string> {
  _resetSecrets();
  for (const name of names) {
    if (!/^[A-Za-z0-9_]+$/.test(name)) throw new SecretBindingError(`Invalid secret name: ${name}`);
    if (isReservedSecret(name)) throw new SecretBindingError(`${name} is a platform key and may not be used by a run`);
    registry.set(name, readSecretFile(name, dir).replace(/\r?\n$/, ''));
  }
  rebuildMatcher();
  return new Map(registry);
}

export type SecretTarget = { origin: string; inputType: string };

/**
 * Replaces {{secret:NAME}} placeholders in `text` with values, enforcing the §6.5 binding:
 * the secret must be declared in spec.secrets and the target's origin and input type must
 * both appear in its binding. Any violation throws SecretBindingError.
 */
export function resolvePlaceholders(text: string, spec: TestSpec, target: SecretTarget): string {
  return text.replace(PLACEHOLDER, (_whole, name: string) => {
    const binding = spec.secrets?.[name];
    if (!binding) throw new SecretBindingError(`Undeclared secret: ${name}`);
    if (!registry.has(name)) throw new SecretBindingError(`Secret not loaded: ${name}`);
    if (!binding.origins.includes(target.origin)) {
      throw new SecretBindingError(`Secret ${name} may not be typed into origin ${target.origin}`);
    }
    if (!binding.input_types.includes(target.inputType)) {
      throw new SecretBindingError(`Secret ${name} may not be typed into input type ${target.inputType}`);
    }
    const value = registry.get(name);
    if (value === undefined) throw new SecretBindingError(`Secret not loaded: ${name}`);
    return value;
  });
}

/** Replaces every loaded secret value, raw or encoded (longest first, in one pass), with its {{secret:NAME}} placeholder. */
export function redact(s: string): string {
  return matcher ? s.replace(matcher, (m) => variants.get(m) ?? m) : s;
}

/** redact() on every string leaf of plain objects and arrays; keys and other values are kept. Use it before serialising. */
export function redactDeep<T>(v: T): T {
  if (typeof v === 'string') return redact(v) as T;
  if (Array.isArray(v)) return v.map(redactDeep) as T;
  if (v === null || typeof v !== 'object') return v;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return v; // Buffer, Date, Map, ...
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)])) as T;
}

/**
 * Puts secret values back into text the harness only COMPARES with the page (assertion names, text
 * and URL patterns): the model wrote them from a redacted snapshot. Never use it for typed text.
 */
export function expandForCheck(text: string, encode: (value: string) => string = (v) => v): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    const value = registry.get(name);
    return value === undefined ? whole : encode(value);
  });
}

/** expandForCheck() for a URL pattern: a value matches literally, in every form that redact() turned into its placeholder. */
export const expandForUrlCheck = (pattern: string): string =>
  expandForCheck(pattern, (value) => `(?:${[...new Set(encodings(value))].map(escapeRegex).join('|')})`);

/** Name of a loaded secret whose literal value appears in `text` outside a placeholder, or null. */
export function literalSecretIn(text: string): string | null {
  const bare = text.replace(PLACEHOLDER, '\0');
  for (const [name, value] of registry) if (value && bare.includes(value)) return name;
  return null;
}

/** Clears the registry (also a test hook). */
export function _resetSecrets(): void {
  registry.clear();
  rebuildMatcher();
}
