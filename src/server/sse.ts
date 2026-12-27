import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { readText } from './files.ts';
import { readProgress } from './progress.ts';
import type { RunStore } from './run-store.ts';

export interface SseTiming {
  pollMs: number;
  heartbeatMs: number; // below the idle timeouts of common proxies (60–100 s)
  runnerMs: number; // how often to ask the runner whether the run has ended without a result
}
export const SSE_TIMING: SseTiming = { pollMs: 500, heartbeatMs: 20_000, runnerMs: 5000 };

/** §16.2 event stream: timeline lines, `status` and `progress` changes, then one `done`. */
export function serveEvents(res: ServerResponse, store: RunStore, id: string, timing: SseTiming = SSE_TIMING): void {
  store.requireRunDir(id);
  const art = store.artDir(id);
  const eventsFile = path.join(art, 'events.jsonl');
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-content-type-options': 'nosniff',
  });
  res.write('retry: 3000\n\n');
  let offset = 0;
  let lastStatus = '';
  let lastProgress = '';
  let closed = false;
  let asking = false;

  const flushEvents = () => {
    try {
      const size = fs.statSync(eventsFile).size;
      if (size <= offset) return;
      const buf = Buffer.alloc(size - offset);
      const fd = fs.openSync(eventsFile, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, offset);
      } finally {
        fs.closeSync(fd);
      }
      const complete = buf.lastIndexOf(0x0a) + 1;
      offset += complete;
      for (const line of buf.subarray(0, complete).toString('utf8').split('\n')) if (line.trim()) res.write(`data: ${line}\n\n`);
    } catch {
      /* events.jsonl not there yet */
    }
  };
  const finish = (done: string) => {
    if (closed) return;
    stop();
    res.end(`event: done\ndata: ${done}\n\n`);
  };
  const flush = () => {
    if (closed) return;
    const runText = readText(path.join(art, 'run.json')); // before the tail, so `done` never overtakes an event
    flushEvents();
    const s = readText(path.join(art, 'status.json'));
    if (s !== null && s !== lastStatus) {
      lastStatus = s;
      const line = oneLine(s);
      if (line) res.write(`event: status\ndata: ${line}\n\n`);
    }
    const p = JSON.stringify(readProgress(art));
    if (p !== lastProgress) {
      lastProgress = p;
      res.write(`event: progress\ndata: ${p}\n\n`);
    }
    const run = runText === null ? null : oneLine(runText);
    if (run) finish(run);
  };
  const askRunner = async () => {
    if (closed || asking) return;
    asking = true;
    try {
      const { status, ended } = await store.state(id);
      if (!ended) return;
      flush(); // the last events, or a run.json that arrived meanwhile
      finish(JSON.stringify({ status, error: ended.error, exit_code: ended.exit_code, synthetic: true }));
    } catch {
      /* the request dir went away; the client's next request gets the 404 */
    } finally {
      asking = false;
    }
  };

  const timers = [
    setInterval(flush, timing.pollMs),
    setInterval(() => void askRunner(), timing.runnerMs),
    setInterval(() => res.write(': ping\n\n'), timing.heartbeatMs),
  ];
  const stop = () => {
    closed = true;
    for (const t of timers) clearInterval(t);
  };
  res.on('close', stop);
  res.on('error', stop);
  flush();
  void askRunner();
}

/** Re-serialised onto one line (pretty-printed JSON would break SSE framing); null while half-written. */
function oneLine(text: string): string | null {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return null;
  }
}
