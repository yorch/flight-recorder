import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  apiGet,
  artifactUrl,
  type ChaptersFile,
  errorText,
  getJsonLines,
  type LiveProgress,
  type RunDetail,
  type RunEnd,
  type RunJson,
  type StatusInfo,
  type TimelineEvent,
} from './api.ts';
import { startPoll } from './poll.ts';
import { newerStatus } from './status.ts';

export type LinkState = 'connecting' | 'live' | 'reconnecting';

export interface RunData {
  detail: RunDetail | null;
  error: string | null;
  /** The API says this run does not exist. */
  missing: boolean;
  status: StatusInfo | null;
  run: RunJson | null;
  /** Set when the run ended without a run.json (crash, failed start, cancelled in the queue). */
  end: RunEnd | null;
  terminal: boolean;
  events: TimelineEvent[];
  progress: LiveProgress | null;
  shots: string[];
  chapters: ChaptersFile | null;
  link: LinkState;
  reload: () => Promise<RunDetail | null>;
}

const POLL_MS = 4000;
/** report.json lands just after run.json, and some runs never get one: look again a few times, then stop. */
const SETTLE_ROUNDS = 5;
const RETRY_MAX_MS = 30_000;

/** How the run ended, when there is no run.json to say so. */
export function endOf(d: RunDetail | null): RunEnd | null {
  if (!d?.terminal || d.run) return null;
  return {
    status: d.display_status,
    error: d.runner_error,
    exit_code: d.runner_exit_code,
    log_tail: d.runner_log_tail,
  };
}

/**
 * All run-detail IO: the detail API (polled every 4 s until the run has settled), the
 * screenshots list (every 1.5 s while live), the SSE stream (timeline events, `status`,
 * `progress`, `done`) and the terminal artifacts (chapters.json, events.jsonl).
 */
export function useRunDetail(id: string): RunData {
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [liveStatus, setLiveStatus] = useState<StatusInfo | null>(null);
  const [done, setDone] = useState<RunJson | (RunEnd & { synthetic: true }) | null>(null);
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [progress, setProgress] = useState<LiveProgress | null>(null);
  const [shots, setShots] = useState<string[]>([]);
  const [chapters, setChapters] = useState<ChaptersFile | null>(null);
  const [link, setLink] = useState<LinkState>('connecting');
  const eventsSeen = useRef(new Set<number>());

  const load = useCallback(async () => {
    try {
      const d = await apiGet<RunDetail>(`/api/runs/${id}`);
      setDetail(d);
      if (d.progress) setProgress(d.progress);
      setError(null);
      return d;
    } catch (err) {
      if (err instanceof ApiError && err.code === 404) setMissing(true);
      else setError(errorText(err));
      return null;
    }
  }, [id]);

  const loadShots = useCallback(async () => {
    try {
      const { screenshots } = await apiGet<{ screenshots: string[] }>(`/api/runs/${id}/screenshots`);
      setShots((prev) => (prev.length === screenshots.length && prev.every((s, i) => s === screenshots[i]) ? prev : screenshots));
    } catch {
      /* endpoint or dir absent yet */
    }
  }, [id]);

  const loadTerminalArtifacts = useCallback(async () => {
    const [ch, evs] = await Promise.allSettled([
      apiGet<ChaptersFile>(artifactUrl(id, 'chapters.json')),
      getJsonLines<TimelineEvent>(artifactUrl(id, 'events.jsonl')),
      loadShots(),
    ]);
    if (ch.status === 'fulfilled') setChapters(ch.value);
    if (evs.status === 'fulfilled') {
      for (const e of evs.value) eventsSeen.current.add(e.seq);
      setEvents(evs.value);
    }
  }, [id, loadShots]);

  const run = (done && !('synthetic' in done) ? done : null) ?? detail?.run ?? null;
  const end = useMemo(() => (run ? null : (endOf(detail) ?? (done && 'synthetic' in done ? done : null))), [run, detail, done]);
  const terminal = run !== null || end !== null;
  const status = useMemo(() => newerStatus(liveStatus, detail?.status ?? null), [liveStatus, detail]);

  // Detail refresh every 4 s; once the run has ended, until its report is in. The
  // `done` event restarts the loop so the final state shows at once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `done` is the restart trigger
  useEffect(() => {
    if (missing) return;
    let settled = false;
    let rounds = 0;
    return startPoll(
      async () => {
        const d = await load();
        if (!d?.run && !d?.terminal) return;
        await loadTerminalArtifacts();
        settled = d.report !== null || ++rounds >= SETTLE_ROUNDS;
      },
      () => (settled ? null : POLL_MS),
    );
  }, [missing, load, loadTerminalArtifacts, done]);

  // Live screenshots every 1.5 s while the run is non-terminal.
  useEffect(() => {
    if (terminal || missing) return;
    return startPoll(loadShots, () => 1500);
  }, [terminal, missing, loadShots]);

  // SSE: the server closes with a 'done' event once the run has ended. EventSource
  // reconnects by itself after a dropped stream, but gives up for good on a non-200
  // answer (a 502 while the server restarts), so that case is reopened here.
  useEffect(() => {
    if (terminal || missing) return;
    let es: EventSource;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = 1000;
    const json = <T>(m: Event, set: (v: T) => void) => {
      try {
        set(JSON.parse((m as MessageEvent).data as string) as T);
      } catch {
        /* partial write */
      }
    };
    const open = () => {
      es = new EventSource(`/api/runs/${id}/events`);
      es.onopen = () => {
        wait = 1000;
        setLink('live');
      };
      es.onmessage = (m) =>
        json<TimelineEvent>(m, (e) => {
          if (eventsSeen.current.has(e.seq)) return;
          eventsSeen.current.add(e.seq);
          setEvents((prev) => [...prev, e]);
        });
      es.addEventListener('status', (m) => json(m, setLiveStatus));
      es.addEventListener('progress', (m) => json(m, setProgress));
      es.addEventListener('done', (m) => {
        es.close();
        json(m, setDone);
      });
      es.onerror = () => {
        setLink('reconnecting');
        if (es.readyState !== EventSource.CLOSED) return;
        clearTimeout(timer);
        timer = setTimeout(open, wait);
        wait = Math.min(wait * 2, RETRY_MAX_MS);
      };
    };
    open();
    return () => {
      clearTimeout(timer);
      es.close();
      setLink('connecting');
    };
  }, [id, terminal, missing]);

  // The plan is written just before the approval gate opens: fetch it now, not at the next poll.
  const awaiting = status?.phase === 'awaiting_approval';
  useEffect(() => {
    if (awaiting) void load();
  }, [awaiting, load]);

  return { detail, error, missing, status, run, end, terminal, events, progress, shots, chapters, link, reload: load };
}
