import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, errorText } from './api.ts';

/** False once the component is gone: a late response must not navigate or steal focus. */
export function useMounted(): RefObject<boolean> {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

export function usePageTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} · Flight Recorder`;
  }, [title]);
}

/** One GET with explicit loading / error / ready states and a retry. */
export function useResource<T>(path: string): { data: T | null; error: string | null; retry: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useMounted();
  const retry = useCallback(() => {
    setError(null);
    apiGet<T>(path).then(
      (d) => mounted.current && setData(d),
      (err) => mounted.current && setError(errorText(err)),
    );
  }, [path, mounted]);
  useEffect(retry, [retry]);
  return { data, error, retry };
}

/** Current time, ticking every second while `on`. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const iv = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(iv);
  }, [on]);
  return now;
}
