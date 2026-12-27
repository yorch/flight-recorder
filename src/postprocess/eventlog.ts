import type { TimelineEvent } from '../events.ts';

/** Parses events.jsonl. A killed run can leave a partial last line, which is skipped; earlier damage still throws. */
export function parseEventLog(text: string): TimelineEvent[] {
  const lines = text.split('\n').filter((l) => l.trim());
  return lines.flatMap((line, i) => {
    try {
      return [JSON.parse(line) as TimelineEvent];
    } catch (err) {
      if (i === lines.length - 1) return [];
      throw err;
    }
  });
}
