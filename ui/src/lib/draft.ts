// Unsent work (new-run form, plan edits) survives navigation and reloads: it is kept
// in sessionStorage, so it stays in this browser tab and disappears with it.
const PREFIX = 'fr.draft.';

export function readDraft<T>(key: string): T | null {
  try {
    return JSON.parse(sessionStorage.getItem(PREFIX + key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

export function writeDraft(key: string, value: unknown): void {
  try {
    if (value === null) sessionStorage.removeItem(PREFIX + key);
    else sessionStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage blocked or full: drafts are best effort */
  }
}
