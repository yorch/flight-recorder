/** Splits a bind/upstream address: `host:port`, `[v6]:port`, or a bare host or port with the other part defaulted. */
export function splitHostPort(value: string, fallback: { host: string; port: number }): { host: string; port: number } {
  if (/^\d+$/.test(value)) return { ...fallback, port: Number(value) };
  const m = /^(\[[^\]]+\]|[^:]*)(?::(\d+))?$/.exec(value.trim());
  const port = m?.[2] === undefined ? fallback.port : Number(m[2]);
  if (!m || port > 65535) throw new Error(`invalid address '${value}' (expected host:port)`);
  return { host: m[1].replace(/^\[|\]$/g, '') || fallback.host, port };
}
