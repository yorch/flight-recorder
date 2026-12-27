import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EventInput, TimelineEvent } from '../../src/events.ts';
import { buildChapters, toVtt } from '../../src/postprocess/chapters.ts';
import { parseEventLog } from '../../src/postprocess/eventlog.ts';
import { setChaptersVerdict } from '../../src/postprocess/render.ts';
import { buildTimeMap, mapTime, type Segment, setptsExpr, sumExpr } from '../../src/postprocess/timemap.ts';
import { zoomExprs } from '../../src/postprocess/zoom.ts';

/** Depth of the tree ffmpeg's parser builds: binary operators associate left, calls add one level. */
function exprDepth(expr: string): number {
  const tok = expr.match(/\d+(\.\d+)?|[a-z]+|./gi) ?? [];
  let i = 0;
  const binary = (ops: string, next: () => number) => () => {
    let d = next();
    while (ops.includes(tok[i] ?? ' ')) {
      i++;
      d = 1 + Math.max(d, next());
    }
    return d;
  };
  const primary = (): number => {
    const t = tok[i++];
    if (t === '-') return primary();
    const call = tok[i] === '(' && /^[a-z]/i.test(t);
    if (t !== '(' && !call) return 1;
    if (call) i++;
    let d = sum();
    while (tok[i] === ',') {
      i++;
      d = Math.max(d, sum());
    }
    assert.equal(tok[i++], ')');
    return call ? d + 1 : d;
  };
  const term = binary('*/', primary);
  const sum: () => number = binary('+-', term);
  const depth = sum();
  assert.equal(i, tok.length, `unparsed tail: ${tok.slice(i, i + 10).join('')}`);
  return depth;
}

const clip = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

describe('long runs stay inside ffmpeg expression depth (§7.2)', () => {
  const segments: Segment[] = [];
  let out = 0;
  for (let n = 0; n < 500; n++) {
    const speed = n % 2 ? 1 : 8;
    segments.push({ inStart: n * 2, inEnd: n * 2 + 2, outStart: out, speed });
    out += 2 / speed;
  }

  it('setptsExpr over 500 segments is shallow and still exact', () => {
    const expr = setptsExpr(segments);
    assert.ok(exprDepth(expr) <= 20, `depth ${exprDepth(expr)}`);
    const f = new Function('T', 'clip', `return ${expr}`) as (T: number, c: typeof clip) => number;
    for (let T = 0; T <= 1000; T += 7.3) assert.ok(Math.abs(f(T, clip) - mapTime(segments, T)) < 0.01, `T=${T}`);
  });

  it('zoomExprs over 500 windows is shallow', () => {
    const wins = Array.from({ length: 500 }, (_, n) => ({ start: n * 3, end: n * 3 + 2, box: { x: n, y: n, width: 50, height: 50 } }));
    for (const [name, expr] of Object.entries(zoomExprs(wins, 1920, 1080))) {
      assert.ok(exprDepth(expr) <= 20, `${name} depth ${exprDepth(expr)}`);
    }
  });

  it('sumExpr handles zero and one term', () => {
    assert.equal(sumExpr([]), '0');
    assert.equal(sumExpr(['a']), 'a');
  });
});

describe('truncated runs', () => {
  const ev = (t_ms: number, rest: EventInput): TimelineEvent => ({ seq: 0, t_ms, ...rest }) as TimelineEvent;

  it('skips a partial last event line but not earlier damage', () => {
    const ok = JSON.stringify(ev(1, { type: 'RECORDING_STOP' }));
    assert.equal(parseEventLog(`${ok}\n{"seq":2,"ty`).length, 1);
    assert.throws(() => parseEventLog(`{"seq":2,"ty\n${ok}\n`), SyntaxError);
  });

  it('drops chapters that start past the end of the video', () => {
    const events = [1000, 9000, 12000].flatMap((t, n) => [
      ev(t, { type: 'ACTION_START', step_id: `s${n}`, label: `a${n}`, action: 'click', mode: 'ELEMENT' }),
      ev(t + 500, { type: 'ACTION_END', step_id: `s${n}`, status: 'PASSED' }),
    ]);
    const rel = (ms: number) => ms / 1000;
    const segs = buildTimeMap(events, rel, 3);
    const chapters = buildChapters(events, segs, rel);
    assert.deepEqual(
      chapters.map((c) => c.id),
      ['s0'],
    );
    assert.ok(chapters[0].end > chapters[0].start);
  });

  it('keeps a VTT title on one line with no timing arrow', () => {
    const vtt = toVtt([{ id: 's0', title: 'a ---> b\n\n00:00 -->> c', status: 'PASSED', start: 0, end: 1 }]);
    assert.equal(vtt.split('\n')[4], 'a -> b 00:00 ->> c (PASSED)');
  });
});

describe('setChaptersVerdict', () => {
  it('replaces the RUN_END verdict of a run that failed later, and needs no chapters.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chapters-'));
    setChaptersVerdict(dir, 'FAILED', 'x');
    assert.deepEqual(fs.readdirSync(dir), []);
    const file = path.join(dir, 'chapters.json');
    fs.writeFileSync(file, JSON.stringify({ run_id: 'r', status: 'PASSED', summary: 'ok', chapters: [] }));
    setChaptersVerdict(dir, 'FAILED', 'Harness error: could not read proxy access log');
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(after, { run_id: 'r', status: 'FAILED', summary: 'Harness error: could not read proxy access log', chapters: [] });
  });
});
