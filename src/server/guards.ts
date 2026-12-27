import type { IncomingMessage } from 'node:http';
import path from 'node:path';

/** §16.2: Host must be the localhost publisher — blocks DNS rebinding. */
export function hostAllowed(host: string | undefined, allowed: string[]): boolean {
  if (!host) return false;
  return allowed.includes(host.trim().toLowerCase());
}

/**
 * UI_ALLOWED_HOSTS: names as an operator may write them, to the form a browser sends as `Host`:
 * lower case, no scheme, and no port when it is the default one (443 behind a tunnel, or 80).
 */
export function parseAllowedHosts(list: string, onBad: (entry: string) => void = () => {}): string[] {
  const out: string[] = [];
  for (const entry of list.split(',').map((h) => h.trim())) {
    if (!entry) continue;
    const m = /^(?:https?:\/\/)?([a-z0-9.-]+|\[[0-9a-f:]+\])(:\d+)?\/?$/i.exec(entry);
    if (m && URL.canParse(`http://${m[1]}${m[2] ?? ''}`))
      out.push(`${m[1]}${/^:(80|443)$/.test(m[2] ?? '') ? '' : (m[2] ?? '')}`.toLowerCase());
    else onBad(entry);
  }
  return out;
}

/** Origin's host:port must be one of the localhost publishers. */
export function originAllowed(origin: string | undefined, allowed: string[]): boolean {
  if (!origin) return false;
  try {
    return allowed.includes(new URL(origin).host.toLowerCase());
  } catch {
    return false;
  }
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * §16.2 CSRF guard for mutating requests: Origin must be present and match (missing
 * Origin is rejected — see §16.4 criterion 28), and the Content-Type must be JSON or
 * multipart so a cross-site form or a text/plain fetch cannot reach the API.
 */
export function mutationGuard(
  method: string | undefined,
  headers: IncomingMessage['headers'],
  allowed: string[],
): 'ok' | 'bad-origin' | 'bad-content-type' {
  if (!MUTATING.has(method ?? '')) return 'ok';
  if (!originAllowed(headers.origin as string | undefined, allowed)) return 'bad-origin';
  const ct = String(headers['content-type'] ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (ct !== 'application/json' && ct !== 'multipart/form-data') return 'bad-content-type';
  return 'ok';
}

const ARTIFACT_DIRECTIVES = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";
export const ARTIFACT_CSP = `sandbox; ${ARTIFACT_DIRECTIVES}`;
/**
 * report.html alone keeps its origin: Chrome refuses to load its chapters <track> into the
 * opaque origin of a bare `sandbox`. An origin is only useful to code, and none can run:
 * the sandbox has no allow-scripts (nor allow-forms or allow-popups-to-escape-sandbox),
 * and default-src 'none' denies scripts, frames and connections a second time.
 * Never add allow-scripts here: the two together would undo the sandbox.
 */
export const REPORT_CSP = `sandbox allow-same-origin; ${ARTIFACT_DIRECTIVES}; base-uri 'none'; form-action 'none'`;

/**
 * Chrome's own player for a video opened directly is a document with this policy, and in the opaque
 * origin of a sandbox `media-src 'self'` matches nothing. The type is fixed (nosniff), so nothing in it can run.
 */
export const MEDIA_CSP = `${ARTIFACT_DIRECTIVES}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/** CSP for an artifact, by its path under the artifacts root (`<run_id>/…`). */
export function artifactCsp(rel: string): string {
  if (/\.(mp4|mkv|webm)$/i.test(rel)) return MEDIA_CSP;
  return /^[^/\\]+[/\\]report\.html$/.test(rel) ? REPORT_CSP : ARTIFACT_CSP;
}

/** §16.2: the console may not be framed (its buttons act without a login) and loads only its own code. */
export const SPA_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
};

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.vtt': 'text/vtt',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.html': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

export function contentTypeFor(file: string): string {
  const dot = file.lastIndexOf('.');
  return (dot >= 0 && MIME[file.slice(dot).toLowerCase()]) || 'application/octet-stream';
}

/**
 * Resolves `segments` under `root`, rejecting any segment that is empty, a dot
 * segment, or outside [A-Za-z0-9._ -]. Returns null on traversal attempts.
 */
export function resolveUnder(root: string, segments: string[]): string | null {
  const parts: string[] = [];
  for (const raw of segments) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (seg === '' || seg === '.' || seg === '..' || seg.includes('\0') || !/^[A-Za-z0-9._ -]+$/.test(seg)) return null;
    parts.push(seg);
  }
  const base = path.resolve(root);
  const abs = path.resolve(base, ...parts);
  if (abs !== base && !abs.startsWith(`${base}${path.sep}`)) return null;
  return abs;
}
