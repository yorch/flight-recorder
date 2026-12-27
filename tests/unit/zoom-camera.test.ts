import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import type { Box, EventInput, TimelineEvent } from '../../src/events.ts';
import { PARAMS } from '../../src/postprocess/params.ts';
import { buildTimeMap, mapTime, outputDuration } from '../../src/postprocess/timemap.ts';
import { buildZoomWindows, cameraMoves, type ZoomWindow, zoomExprs } from '../../src/postprocess/zoom.ts';

const W = 1920;
const H = 1080;
const SCREEN = { width: W, height: H };
const R = PARAMS.ZOOM_RAMP;
const TL: Box = { x: 40, y: 40, width: 120, height: 40 };
const BR: Box = { x: 1740, y: 980, width: 120, height: 40 };

const clip = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** Evaluates the emitted ffmpeg expressions, without zoompan's own clamping, so an out-of-range value shows. */
function camera(wins: ZoomWindow[]) {
  const { z, x, y } = zoomExprs(wins, W, H);
  const f = new Function('it', 'clip', 'cos', 'PI', `return { z: ${z}, x: ${x}, y: ${y} }`);
  return (t: number) => f(t, clip, Math.cos, Math.PI) as { z: number; x: number; y: number };
}

const sees = (v: { z: number; x: number; y: number }, b: Box) =>
  v.x <= b.x + 0.01 && v.y <= b.y + 0.01 && v.x + W / v.z >= b.x + b.width - 0.01 && v.y + H / v.z >= b.y + b.height - 0.01;

/** Samples at frame rate: stays inside the frame and the intended zoom, and no edge outruns a full-frame pan in ZOOM_RAMP. */
function assertSmooth(wins: ZoomWindow[], until: number) {
  const at = camera(wins);
  const maxStep = (size: number) => ((Math.PI / 2) * size) / R / PARAMS.FPS + 0.01;
  let prev = at(0);
  for (let n = 0; n <= until * PARAMS.FPS; n++) {
    const v = at(n / PARAMS.FPS);
    const msg = `frame ${n}: ${JSON.stringify({ prev, v })}`;
    assert.ok(v.z >= 1 - 1e-6 && v.z <= PARAMS.ZOOM_MAX + 1e-6, msg);
    assert.ok(v.x >= -0.01 && v.x + W / v.z <= W + 0.01 && v.y >= -0.01 && v.y + H / v.z <= H + 0.01, msg);
    assert.ok(Math.abs(v.x - prev.x) <= maxStep(W) && Math.abs(v.y - prev.y) <= maxStep(H), msg);
    assert.ok(Math.abs(W / v.z - W / prev.z) <= maxStep(W), msg);
    prev = v;
  }
}

/** A run of clicks, each 0.6 s long with its target 0.3 s in, separated by `think` seconds. */
function run(boxes: (Box | undefined)[], think: number, point = { x: 960, y: 540 }) {
  const events: TimelineEvent[] = [];
  const add = (t: number, rest: EventInput) => events.push({ seq: 0, t_ms: t * 1000, ...rest } as TimelineEvent);
  const targets = boxes.map((box, i) => {
    const t = 2 + i * (think + 0.6);
    const step_id = `s${i}`;
    add(t, { type: 'ACTION_START', step_id, label: step_id, action: 'click', mode: 'ELEMENT' });
    add(t + 0.3, { type: 'ACTION_TARGET', step_id, point, box });
    add(t + 0.6, { type: 'ACTION_END', step_id, status: 'PASSED' });
    return t + 0.3;
  });
  const rel = (ms: number) => ms / 1000;
  const segs = buildTimeMap(events, rel, 2 + boxes.length * (think + 0.6) + 3);
  const wins = buildZoomWindows(events, segs, rel, SCREEN);
  return { wins, total: outputDuration(segs), out: (t: number) => mapTime(segs, t), targets };
}

describe('camera between far-apart targets (§7.3)', () => {
  const boxes = Array.from({ length: 10 }, (_, i) => (i % 2 ? BR : TL));

  for (const think of [0.5, 1, 2, 3, 5, 7, 9, 20]) {
    it(`frames every target at full zoom with ${think} s of thinking`, () => {
      const { wins, total, out, targets } = run(boxes, think);
      assert.equal(wins.length, 10);
      assertSmooth(wins, total);
      const at = camera(wins);
      targets.forEach((t, i) => {
        // from the target until the action has ended
        for (const s of [0, 0.1, 0.2, 0.3]) {
          const v = at(out(t + s));
          assert.ok(Math.abs(v.z - 2) < 0.01 && sees(v, boxes[i]), `action ${i} +${s}: ${JSON.stringify(v)}`);
        }
      });
    });
  }

  it('goes straight to the next target, and back to the full frame across a longer gap', () => {
    const near = camera([
      { start: 1, end: 3, box: TL },
      { start: 3.9, end: 6, box: BR },
    ]);
    for (let t = 1 + R; t <= 6 - R; t += 1 / 30) assert.ok(near(t).z > 1.99, `t=${t}`);
    const far = camera([
      { start: 1, end: 3, box: TL },
      { start: 4.1, end: 6, box: BR },
    ]);
    assert.deepEqual(far(3.5), { z: 1, x: 0, y: 0 });
  });

  it('changes zoom level smoothly when a small target follows a wide one', () => {
    const wins = [
      { start: 1, end: 3, box: { x: 0, y: 500, width: 1900, height: 500 } },
      { start: 3.2, end: 5, box: TL },
    ];
    assertSmooth(wins, 6);
    assert.ok(Math.abs(camera(wins)(2).z - 1) < 1e-6);
    assert.ok(Math.abs(camera(wins)(3.6).z - 2) < 1e-6);
  });
});

describe('merging near targets (§7.3)', () => {
  it('merges a chain only while the union box still zooms to ZOOM_MERGE_MIN', () => {
    const { wins } = run(
      [0, 80, 160, 240, 320, 400].map((dy) => ({ x: 300, y: 200 + dy, width: 200, height: 40 })),
      1,
    );
    assert.deepEqual(
      wins.map((w) => w.box.height),
      [200, 200], // a fourth field would make 280, and 1080 / (3 * 280) is under 1.5
    );
    for (const { view } of cameraMoves(wins, W, H).slice(0, -1)) assert.ok(1 / view.scale >= PARAMS.ZOOM_MERGE_MIN);
  });
  it('merges below ZOOM_MERGE_MIN when that costs neither target any zoom', () => {
    assert.equal(run([undefined, undefined, undefined], 1).wins.length, 1); // repeated coordinate action, 1.33x
    const wide = { x: 0, y: 0, width: 1800, height: 900 };
    assert.equal(run([wide, wide], 1).wins.length, 1);
    assert.equal(run([wide, TL], 1).wins.length, 2);
  });
  it('keeps the merged view still', () => {
    const { wins } = run([TL, { ...TL, y: 120 }], 1);
    assert.equal(wins.length, 1);
    assert.equal(cameraMoves(wins, W, H).length, 2);
  });
});

describe('degenerate windows', () => {
  it('stays smooth when windows overlap, coincide, or are shorter than the ramps', () => {
    const at = (starts: number[], len: number) => starts.map((start, i) => ({ start, end: start + len, box: i % 2 ? BR : TL }));
    for (const wins of [at([0, 0, 0], 1.2), at([0, 0.1, 0.2, 0.3, 0.4], 1), at([1, 1.05], 0.1), at([0], 0.01), at([1, 1.3, 9], 5)]) {
      assertSmooth(wins, 20);
      assert.deepEqual(camera(wins)(20), { z: 1, x: 0, y: 0 });
      const moves = cameraMoves(wins, W, H);
      moves.forEach((m, i) => {
        assert.ok(m.to - m.from >= R - 1e-9 && m.from >= (moves[i - 1]?.to ?? 0), JSON.stringify(moves));
      });
    }
  });
  it('handles empty, off-screen and larger-than-screen boxes', () => {
    const boxes = [
      { x: 500, y: 500, width: 0, height: 0 },
      { x: -300, y: -300, width: 50, height: 50 },
      { x: 2500, y: 2500, width: 50, height: 50 },
      { x: -100, y: -100, width: 4000, height: 4000 },
    ];
    const { wins, total } = run(boxes, 3);
    assert.equal(wins.length, 4);
    assertSmooth(wins, total);
  });
  it('does not drift over hundreds of moves', () => {
    const wins = Array.from({ length: 501 }, (_, i) => ({
      start: i * 2,
      end: i * 2 + 1.5,
      box: { x: (i * 337) % 1800, y: (i * 191) % 1000, width: 77, height: 33 },
    }));
    assertSmooth(wins.slice(0, 60), 125);
    const end = camera(wins)(2000);
    assert.ok(Math.abs(end.z - 1) < 1e-6 && Math.abs(end.x) < 1e-6 && Math.abs(end.y) < 1e-6);
  });
});
