import { redactDeep } from '../secrets.ts';
import type { Observation } from './contract.ts';

export const MASKED_PASSWORD = '[password hidden]';

/** `- <node key>: <scalar>` as Playwright renders it; the key may be single-quoted YAML. */
const VALUE_LINE = /^(\s*- (?:'(?:[^']|'')*'|[a-z]+(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])*): )(.+)$/;

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

function scalar(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  try {
    return JSON.parse(raw.replace(/\\x([0-9a-f]{2})/g, '\\u00$1')) as string;
  } catch {
    return raw;
  }
}

/**
 * Makes an observation safe to send and store (§2.6): node text equal to the current value of a
 * password field is hidden whatever it is (a half-typed secret does not match redact()), and
 * every loaded secret becomes its placeholder in all strings. `passwordValues` are the values of
 * the page's `input[type=password]` elements, all frames, read together with the snapshot.
 */
export function maskObservation(obs: Observation, passwordValues: readonly string[] = []): Observation {
  const hidden = new Set(passwordValues.map(squash).filter(Boolean));
  const aria =
    hidden.size && obs.aria_snapshot
      ? obs.aria_snapshot
          .split('\n')
          .map((line) => {
            const m = VALUE_LINE.exec(line);
            return m && hidden.has(squash(scalar(m[2]))) ? `${m[1]}"${MASKED_PASSWORD}"` : line;
          })
          .join('\n')
      : obs.aria_snapshot;
  return redactDeep(aria === undefined ? obs : { ...obs, aria_snapshot: aria });
}
