import path from 'node:path';
import { listScreenshots, readJsonFile, readLines } from './files.ts';

type TimelineEventLike = {
  type?: string;
  t_ms?: number;
  step_id?: string;
  action?: string;
  label?: string;
  plan_step?: string | null;
  status?: string;
  error?: string;
};

export interface ProgressInput {
  status?: { phase?: string; plan_step?: string | null; step_id?: string | null };
  plan?: { steps?: { id: string }[] };
  events: unknown[];
  transcript: unknown[];
  screenshots: string[];
}

/**
 * §16.3 live progress: everything the harness currently knows about a run. The detail
 * API embeds it and the SSE stream emits it as `progress` events whenever it changes.
 * `now` is the end of the elapsed-time counter unless the timeline has a RUN_END.
 */
export function computeProgress(input: ProgressInput, now: number) {
  const status = input.status ?? {};
  const starts = new Map<string, { kind: string; label: string; plan_step: string | null }>();
  const ends = new Map<string, { status?: string; error?: string }>();
  let t0: number | null = null;
  let tEnd: number | null = null;
  let planStep: string | null = status.plan_step ?? null;
  let stepId: string | null = status.step_id ?? null;
  for (const e of input.events as TimelineEventLike[]) {
    if (e.type === 'RUN_START' && typeof e.t_ms === 'number') t0 = e.t_ms;
    if (e.type === 'RUN_END' && typeof e.t_ms === 'number') tEnd = e.t_ms;
    if (e.type === 'ACTION_START' && e.step_id) {
      starts.set(e.step_id, { kind: e.action ?? '?', label: e.label ?? '', plan_step: e.plan_step ?? null });
      if (e.plan_step) planStep = e.plan_step;
      stepId = e.step_id;
    }
    if (e.type === 'ACTION_END' && e.step_id) ends.set(e.step_id, { status: e.status, error: e.error });
  }

  const steps = [...starts.entries()].map(([id, s]) => {
    const end = ends.get(id);
    return {
      step_id: id,
      kind: s.kind,
      label: s.label,
      plan_step: s.plan_step,
      result: end?.status ? end.status.toLowerCase() : 'running',
      ...(end?.error ? { error: end.error } : {}),
    };
  });

  // A step_done ACTION pair carries the plan step's verdict; the plan step that
  // owns the latest ACTION_START is 'running'; the rest stay 'open'.
  const stepVerdict = new Map<string, string>();
  for (const [id, s] of starts) {
    const verdict = ends.get(id)?.status;
    if (s.kind === 'step' && s.plan_step && verdict) stepVerdict.set(s.plan_step, verdict.toLowerCase());
  }
  const planSteps = (input.plan?.steps ?? []).map((s) => ({
    id: s.id,
    status: stepVerdict.get(s.id) ?? (s.id === planStep ? 'running' : 'open'),
  }));

  const tokens = { input: 0, output: 0 };
  for (const raw of input.transcript) {
    const u = (raw as { usage?: { input_tokens?: number; output_tokens?: number } }).usage;
    tokens.input += u?.input_tokens ?? 0;
    tokens.output += u?.output_tokens ?? 0;
  }

  return {
    phase: status.phase ?? null,
    plan_step: planStep,
    step_id: stepId,
    plan_steps: planSteps,
    steps,
    latest_screenshot: input.screenshots.at(-1) ?? null,
    counters: { elapsed_s: t0 === null ? null : Math.max(0, Math.round(((tEnd ?? now) - t0) / 1000)), steps: steps.length, tokens },
    events: input.events.length,
  };
}

export function readProgress(art: string, now = Date.now(), events = readLines(path.join(art, 'events.jsonl'))) {
  return computeProgress(
    {
      status: readJsonFile(path.join(art, 'status.json')),
      plan: readJsonFile(path.join(art, 'plan.json')),
      events,
      transcript: readLines(path.join(art, 'agent', 'transcript.jsonl')),
      screenshots: listScreenshots(art),
    },
    now,
  );
}
