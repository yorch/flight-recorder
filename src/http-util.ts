import type { IncomingMessage, ServerResponse } from 'node:http';
import type * as z from 'zod';

/** Helpers shared by the two HTTP services (§16.1 runner, §16.2 control plane). */

export const JSON_BODY_CAP = 1024 * 1024; // §16.2: 1 MB JSON bodies
const OVERSIZE_DRAIN_MS = 15_000;

export class HttpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export function json(res: ServerResponse, code: number, body: unknown): void {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' };
  if (code === 413) headers.connection = 'close'; // the rest of an oversized body may still be in flight
  res.writeHead(code, headers);
  res.end(JSON.stringify(body));
}

/**
 * Buffers a request body up to `cap` bytes. An oversized body is discarded unbuffered
 * and rejected with 413 only once the client has finished sending (or after `drainMs`):
 * closing mid-upload would reach a browser as a connection reset instead of the 413.
 */
export function readBody(req: IncomingMessage, cap = JSON_BODY_CAP, drainMs = OVERSIZE_DRAIN_MS): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    let timer: NodeJS.Timeout | undefined;
    const tooLarge = () => reject(new HttpError(413, 'request body too large'));
    const overflow = () => {
      chunks = [];
      timer ??= setTimeout(tooLarge, drainMs);
    };
    if (Number(req.headers['content-length'] ?? 0) > cap) overflow();
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (timer) return;
      if (size > cap) overflow();
      else chunks.push(c);
    });
    req.on('end', () => {
      clearTimeout(timer);
      if (timer) tooLarge();
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const MAX_ISSUES = 5;

/**
 * Zod issues as a sentence, `allowed_hosts[0]: invalid allowed_hosts entry ('bad host!')`.
 * Pass the parsed `input` to quote offending string values; never pass secret values.
 */
export function formatZodError(err: Pick<z.ZodError, 'issues'>, input?: unknown): string {
  const lines = err.issues.slice(0, MAX_ISSUES).map((issue) => {
    let where = '';
    let value = input;
    for (const key of issue.path) {
      where += typeof key === 'number' ? `[${key}]` : `${where ? '.' : ''}${String(key)}`;
      value = value && typeof value === 'object' ? (value as Record<PropertyKey, unknown>)[key] : undefined;
    }
    const message = issue.message.replace(/^Invalid input: /, '');
    return `${where ? `${where}: ` : ''}${message}${typeof value === 'string' && value ? ` ('${value.slice(0, 100)}')` : ''}`;
  });
  const more = err.issues.length - lines.length;
  return `${lines.join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
}

/** One-sentence text for any thrown value, with ZodErrors formatted. */
export function errorText(err: unknown, input?: unknown): string {
  if (err && typeof err === 'object' && Array.isArray((err as { issues?: unknown }).issues))
    return formatZodError(err as z.ZodError, input);
  return err instanceof Error ? err.message : String(err);
}
