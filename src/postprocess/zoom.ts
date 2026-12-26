import type { Box, Size, TimelineEvent } from '../events.ts';
import { PARAMS } from './params.ts';
import { mapTime, type Segment, sumExpr } from './timemap.ts';

export interface ZoomWindow {
  start: number; // output seconds
  end: number;
  box: Box;
}

const unionBox = (a: Box, b: Box): Box => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
};

const zoomLevel = (b: Box, s: Size, p = PARAMS) =>
  Math.min(p.ZOOM_MAX, Math.max(1, Math.min(s.width / (b.width * p.ZOOM_CONTEXT), s.height / (b.height * p.ZOOM_CONTEXT))));

/**
 * Zoom windows in output time (§7.3). Each action with an ACTION_TARGET zooms from
 * mapTime(target) − ZOOM_RAMP to mapTime(ACTION_END + ZOOM_HOLD); coordinate-mode
 * actions use DEFAULT_TARGET centered on the point. Windows closer than ZOOM_MERGE_GAP
 * merge if the union box still zooms to ZOOM_MERGE_MIN, or as far as either box alone.
 */
export function buildZoomWindows(
  events: TimelineEvent[],
  segments: Segment[],
  rel: (ms: number) => number,
  screen: Size,
  p = PARAMS,
): ZoomWindow[] {
  const target = new Map<string, { point: { x: number; y: number }; box?: Box; t: number }>();
  const ends = new Map<string, number>();
  for (const ev of events) {
    if (ev.type === 'ACTION_TARGET') target.set(ev.step_id, { point: ev.point, box: ev.box, t: ev.t_ms });
    if (ev.type === 'ACTION_END') ends.set(ev.step_id, ev.t_ms);
  }
  const wins: ZoomWindow[] = [];
  for (const [stepId, t] of target) {
    const endMs = ends.get(stepId);
    if (endMs === undefined) continue;
    const box = t.box ?? {
      x: t.point.x - p.DEFAULT_TARGET.width / 2,
      y: t.point.y - p.DEFAULT_TARGET.height / 2,
      width: p.DEFAULT_TARGET.width,
      height: p.DEFAULT_TARGET.height,
    };
    const start = Math.max(0, mapTime(segments, rel(t.t)) - p.ZOOM_RAMP);
    const end = mapTime(segments, rel(endMs) + p.ZOOM_HOLD);
    if (end <= start) continue;
    wins.push({ start, end, box });
  }
  wins.sort((a, b) => a.start - b.start);
  const merged: ZoomWindow[] = [];
  for (const w of wins) {
    const last = merged.at(-1);
    const union = last && unionBox(last.box, w.box);
    const level = (b: Box) => zoomLevel(b, screen, p);
    if (
      last &&
      union &&
      w.start - last.end <= p.ZOOM_MERGE_GAP &&
      level(union) >= Math.min(p.ZOOM_MERGE_MIN, Math.max(level(last.box), level(w.box)))
    ) {
      last.end = Math.max(last.end, w.end);
      last.box = union;
    } else {
      merged.push({ ...w });
    }
  }
  return merged;
}

interface View {
  x: number;
  y: number;
  scale: number; // visible fraction of the frame, 1/zoom
}

/**
 * Camera moves (§7.3), one after another and never overlapping. The camera reaches a window's view at start + ZOOM_RAMP
 * and leaves it at end − ZOOM_RAMP: straight to the next view if that window is within ZOOM_MERGE_GAP, else to the full
 * frame. A move never takes less than ZOOM_RAMP; when actions are too close for that, the camera arrives late.
 */
export function cameraMoves(wins: ZoomWindow[], W: number, H: number, p = PARAMS): { from: number; to: number; view: View }[] {
  const full: View = { x: 0, y: 0, scale: 1 };
  const viewOf = ({ box }: ZoomWindow): View => {
    const scale = 1 / zoomLevel(box, { width: W, height: H }, p);
    const fit = (mid: number, size: number) => Math.min(Math.max(mid - (size * scale) / 2, 0), size * (1 - scale));
    return { x: fit(box.x + box.width / 2, W), y: fit(box.y + box.height / 2, H), scale };
  };
  const moves: { from: number; to: number; view: View }[] = [];
  const move = (leave: number, arrive: number, view: View) => {
    const from = Math.max(leave, moves.at(-1)?.to ?? 0);
    moves.push({ from, to: Math.max(arrive, from + p.ZOOM_RAMP), view });
  };
  wins.forEach((w, i) => {
    const next = wins[i + 1];
    const leave = w.end - p.ZOOM_RAMP;
    if (i === 0) move(w.start, w.start + p.ZOOM_RAMP, viewOf(w));
    if (next && next.start - w.end <= p.ZOOM_MERGE_GAP) {
      move(Math.min(leave, next.start), next.start + p.ZOOM_RAMP, viewOf(next));
    } else {
      move(leave, w.end, full);
      if (next) move(next.start, next.start + p.ZOOM_RAMP, viewOf(next));
    }
  });
  return moves;
}

/** Each of 1/zoom, x and y is its full-frame value plus one eased step per move, so the camera path is continuous. */
export function zoomExprs(wins: ZoomWindow[], W: number, H: number, p = PARAMS): { z: string; x: string; y: string } {
  if (!wins.length) return { z: '1', x: '0', y: '0' };
  const moves = cameraMoves(wins, W, H, p);
  const path = (key: keyof View, start: number, digits: number) => {
    let prev = start;
    const steps = moves.flatMap(({ from, to, view }) => {
      const value = Number(view[key].toFixed(digits)); // rounded before differencing, so errors do not add up
      const delta = (value - prev).toFixed(digits);
      prev = value;
      return Number(delta) === 0 ? [] : [`${delta}*(0.5-0.5*cos(PI*clip((it-${from.toFixed(3)})/${(to - from).toFixed(3)},0,1)))`];
    });
    return `${start}+${sumExpr(steps)}`;
  };
  return { z: `1/(${path('scale', 1, 6)})`, x: path('x', 0, 3), y: path('y', 0, 3) };
}
