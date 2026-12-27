/** What is wrong with a stub script, or null. Checked when the form is sent and again when the script is loaded. */
export function stubScriptProblem(script: unknown): string | null {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(script) || !Array.isArray(script.turns)) return 'a stub script is an object with a "turns" list';
  const bad = script.turns.findIndex((t) => !isObject(t) || !isObject(t.action) || typeof t.action.kind !== 'string');
  return bad < 0 ? null : `turns[${bad}] of the stub script needs an "action" with a "kind"`;
}
