import { fmtDateTime, fmtUtc } from '../lib/status.ts';

/** Local date and time; the UTC value is in the tooltip. */
export function Time({ iso }: { iso: string | null }) {
  const utc = fmtUtc(iso);
  return utc ? (
    <time dateTime={iso ?? undefined} title={utc}>
      {fmtDateTime(iso)}
    </time>
  ) : (
    '—'
  );
}
