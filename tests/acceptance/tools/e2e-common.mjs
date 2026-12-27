// Shared by the dockerized UI drivers (ui-e2e.mjs, live-progress-e2e.mjs). The acceptance suite mounts
// it next to them in the flight-recorder-e2e image.
import net from 'node:net';

const UPSTREAM = process.env.UI_UPSTREAM ?? 'host.docker.internal:7070';
export const BASE = process.env.UI_BASE ?? 'http://127.0.0.1:7070';

export const step = (msg) => console.log(`[e2e] ${msg}`);

/** `fail(message)` prints the collected evidence as a failed E2E_RESULT and exits 1. */
export const failer = (ev) => (msg) => {
  ev.error = msg;
  console.log(`E2E_RESULT ${JSON.stringify({ ...ev, ok: false })}`);
  process.exit(1);
};

// The UI is published on the host; relaying container 127.0.0.1:7070 to it keeps the page origin
// 127.0.0.1:7070, which satisfies the server's Host/Origin guards unchanged.
export const startRelay = async () => {
  const [upHost, upPort] = UPSTREAM.split(':');
  const port = Number(new URL(BASE).port || 80);
  const relay = net.createServer((c) => {
    const u = net.createConnection(Number(upPort), upHost);
    c.pipe(u).pipe(c);
    c.on('error', () => {});
    u.on('error', () => {});
  });
  await new Promise((res, rej) => {
    relay.once('error', rej);
    relay.listen(port, '127.0.0.1', res);
  });
  step(`relay 127.0.0.1:${port} -> ${UPSTREAM}`);
  return relay;
};
