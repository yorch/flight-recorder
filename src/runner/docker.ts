import { spawn } from 'node:child_process';

export interface DockerResult {
  code: number;
  stdout: string; // the only stream ids and exit codes are parsed from: docker warns on stderr
  stderr: string;
}

/** One docker invocation (no shell). `args` are passed verbatim to spawn('docker', ...). */
export type DockerExec = (args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<DockerResult>;

const KEEP = 1024 * 1024; // characters of each stream, newest last
const KILL_AFTER_MS = 10_000;

export const dockerExec =
  (cwd: string, command = 'docker'): DockerExec =>
  (args, env, signal) =>
    new Promise((resolve, reject) => {
      // Own process group: Ctrl-C on the runner must not also kill the docker clients it still needs.
      const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const out = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr'] as const) {
        child[name].setEncoding('utf8').on('data', (c: string) => {
          out[name] = (out[name] + c).slice(-KEEP);
        });
      }
      let killTimer: NodeJS.Timeout | undefined;
      const kill = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          /* already gone */
        }
      };
      const abort = () => {
        kill('SIGTERM');
        killTimer = setTimeout(() => kill('SIGKILL'), KILL_AFTER_MS);
      };
      const settled = () => {
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', abort);
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      child.on('error', (err) => {
        settled();
        reject(err);
      });
      child.on('close', (code) => {
        settled();
        resolve({ code: code ?? 1, ...out });
      });
    });
