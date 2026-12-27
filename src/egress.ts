import type { EgressSummary } from './report/types.ts';

export interface AccessLogEntry {
  epoch_s: number;
  client: string;
  listen: string;
  method: string;
  url: string;
  status: number;
  result: string;
}

/** Parses one line of the Squid access log: "%ts.%03tu %>a %>la:%>lp %rm %ru %>Hs %Ss". */
export function parseAccessLogLine(line: string): AccessLogEntry | null {
  const m = /^(\d+(?:\.\d+)?)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\S+)/.exec(line);
  if (!m) return null;
  return { epoch_s: Number(m[1]), client: m[2], listen: m[3], method: m[4], url: m[5], status: Number(m[6]), result: m[7] };
}

/** host:port of a URL; anything else (a CONNECT target) comes back as it is. */
export function hostPort(u: string): string {
  if (!u.includes('://')) return u;
  try {
    const url = new URL(u);
    return `${url.hostname}:${url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80)}`;
  } catch {
    return u;
  }
}
export const targetHostPort = (entry: AccessLogEntry): string => hostPort(entry.url);

/** Hosts Chrome contacts for itself. Exact names: a page's own use of Google must never be taken for one. */
const CHROME_HOSTS = new Set([
  'accounts.google.com',
  'android.clients.google.com',
  'clients2.google.com',
  'clients4.google.com',
  'clientservices.googleapis.com',
  'content-autofill.googleapis.com',
  'edgedl.me.gvt1.com',
  'optimizationguide-pa.googleapis.com',
  'passwordsleakcheck-pa.googleapis.com',
  'redirector.gvt1.com',
  'safebrowsing.googleapis.com',
  'update.googleapis.com',
  'www.google.com',
  'www.gstatic.com',
]);

/** Marks denied hosts as Chrome's own: on the list above, and no page of the run asked for them. */
export function markBackground(s: EgressSummary, pageHosts: ReadonlySet<string>): EgressSummary {
  const own = (host: string) => CHROME_HOSTS.has(host.replace(/:\d+$/, '')) && !pageHosts.has(host);
  return { ...s, denied: s.denied.map((d) => (own(d.host) ? { ...d, background: true } : d)) };
}

export function summarizeAccessLog(text: string): EgressSummary {
  const denied = new Map<string, number>();
  let allowed = 0;
  for (const line of text.split('\n')) {
    const e = parseAccessLogLine(line);
    if (!e) continue;
    if (e.result.startsWith('TCP_DENIED')) {
      const host = targetHostPort(e);
      denied.set(host, (denied.get(host) ?? 0) + 1);
    } else {
      allowed += 1;
    }
  }
  return {
    allowed,
    denied: [...denied.entries()]
      .map(([host, count]) => ({ host, count }))
      .sort((a, b) => b.count - a.count || a.host.localeCompare(b.host)),
  };
}
