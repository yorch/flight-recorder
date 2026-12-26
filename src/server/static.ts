import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { HttpError, json } from '../http-util.ts';
import { artifactCsp, contentTypeFor, resolveUnder, SPA_HEADERS } from './guards.ts';

/**
 * Streams one regular file, honouring a single `bytes=` range: <video> seeking needs 206
 * (the mp4 moov atom sits at the end of ffmpeg output, so Chrome fetches the tail first).
 * The size comes from the opened handle and bounds the read, so a file that is still
 * growing cannot overrun its Content-Length; the handle closes however the response ends.
 */
export async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, headers: Record<string, string>): Promise<void> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(file, 'r');
  } catch {
    throw new HttpError(404, 'not found');
  }
  let start = 0;
  let end = 0;
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new HttpError(404, 'not found');
    const size = st.size;
    end = size - 1;
    const head = { ...headers, 'content-type': contentTypeFor(file), 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? '').trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') start = Math.max(0, size - Number.parseInt(m[2], 10));
      else {
        start = Number.parseInt(m[1], 10);
        if (m[2] !== '') end = Math.min(Number.parseInt(m[2], 10), size - 1);
      }
      if (start > end || start >= size) {
        res.writeHead(416, { ...head, 'content-range': `bytes */${size}` }).end();
        await fh.close();
        return;
      }
      res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    } else res.writeHead(200, { ...head, 'content-length': size });
  } catch (err) {
    await fh.close();
    throw err;
  }
  if (end < start || res.destroyed) {
    res.end();
    await fh.close();
    return;
  }
  const stream = fh.createReadStream({ start, end });
  pipeline(stream, res, () => {
    // Aborted by the client, unreadable, or truncated under us: the promised length can no longer be met.
    if (stream.bytesRead < end - start + 1) res.destroy();
  });
}

/** `segments` come from the RAW url: new URL() already collapses dot segments (literal and %2e). */
export async function serveArtifact(req: IncomingMessage, res: ServerResponse, artifactsDir: string, segments: string[]): Promise<void> {
  const abs = resolveUnder(artifactsDir, segments);
  if (!abs) throw new HttpError(400, 'invalid artifact path');
  await sendFile(req, res, abs, { 'content-security-policy': artifactCsp(path.relative(path.resolve(artifactsDir), abs)) });
}

export async function serveSpa(req: IncomingMessage, res: ServerResponse, uiDist: string, pathname: string): Promise<void> {
  const index = path.join(uiDist, 'index.html');
  if (!fs.existsSync(index)) return json(res, 200, { ok: true, service: 'flight-recorder-ui', ui: 'not built' });
  const abs = pathname === '/' ? index : resolveUnder(uiDist, pathname.split('/').filter(Boolean));
  const file = abs && fs.statSync(abs, { throwIfNoEntry: false })?.isFile() ? abs : index; // SPA fallback
  await sendFile(req, res, file, SPA_HEADERS);
}
