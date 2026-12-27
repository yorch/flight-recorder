import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { errorText, HttpError, json, readBody } from '../http-util.ts';
import { networkEntries } from '../network.ts';
import { isReservedSecret } from '../reserved-secrets.ts';
import { atomicWrite, listScreenshots, readText } from './files.ts';
import { buildSpec, FormError, parseJsonBody, parseRunForm, resolveModel, stubScriptText } from './form.ts';
import { hostAllowed, mutationGuard } from './guards.ts';
import { MultipartError } from './multipart.ts';
import { createRunStore } from './run-store.ts';
import type { RunnerClient } from './runner-client.ts';
import { type SseTiming, serveEvents } from './sse.ts';
import { serveArtifact, serveSpa } from './static.ts';
import { sendZip } from './zip.ts';

export interface ServerDeps {
  dataDir: string;
  artifactsDir: string;
  secretsDir: string;
  uiDist: string; // may not exist (the server also runs without a built SPA)
  allowedHosts: () => string[];
  runner: RunnerClient;
  sse?: SseTiming; // injectable for tests
  watchMs?: number; // how often to look for runs that ended while nobody had the console open; off by default
}

/** §16.2 routing: guards, then one handler per route. The work lives in the sibling modules. */
export function createApiHandler(deps: ServerDeps) {
  const store = createRunStore(deps);
  // Listing records how a run ended (ended.json), which must happen before the runner can go away.
  if (deps.watchMs) setInterval(() => void store.list().catch(() => {}), deps.watchMs).unref();

  const createRun = async (req: IncomingMessage) => {
    const { form, files } = await parseRunForm(req);
    const spec = buildSpec(form);
    const model = resolveModel(form);
    const stubText = stubScriptText(form);
    const request = {
      model,
      requested_model: form.model,
      form: {
        title: form.title ?? null,
        instructions: form.instructions,
        start_url: form.start_url,
        review_plan: form.review_plan ?? false,
        credentials: (form.credentials ?? []).map((c) => ({ name: c.name, input_types: c.input_types })),
      },
    };
    return store.submit(request, (dir) => {
      for (const f of files) fs.writeFileSync(path.join(dir, 'assets', f.filename), f.data);
      if (stubText !== null) fs.writeFileSync(path.join(dir, 'stub', 'script.json'), stubText);
      atomicWrite(path.join(dir, 'spec.json'), `${JSON.stringify(spec, null, 2)}\n`);
    });
  };

  const secretNames = (): string[] => {
    try {
      return fs
        .readdirSync(deps.secretsDir)
        .filter((f) => !isReservedSecret(f) && !f.startsWith('.') && fs.statSync(path.join(deps.secretsDir, f)).isFile())
        .sort();
    } catch {
      return [];
    }
  };

  const models = (): string[] => {
    const has = (f: string) => fs.existsSync(path.join(deps.secretsDir, f));
    return [
      ...(has('ANTHROPIC_API_KEY') ? ['anthropic/claude-opus-5-5'] : []),
      ...(has('OPENAI_API_KEY') ? ['openai/gpt-6-astra'] : []),
      'stub',
    ];
  };

  const runRoute = async (req: IncomingMessage, res: ServerResponse, id: string, sub: string | undefined): Promise<void> => {
    if (req.method === 'GET') {
      if (!sub) return json(res, 200, await store.detail(id));
      if (sub === 'events') return serveEvents(res, store, id, deps.sse);
      if (sub === 'evidence.zip') {
        if (!(await store.detail(id)).terminal) throw new HttpError(409, 'the run has not finished yet');
        return sendZip(res, store.artDir(id), id);
      }
      if (sub === 'screenshots') {
        store.requireRunDir(id);
        return json(res, 200, { screenshots: listScreenshots(store.artDir(id)) });
      }
      if (sub === 'network') {
        store.requireRunDir(id);
        const art = store.artDir(id);
        const proxyLog = readText(path.join(art, 'logs', 'proxy-access.log'));
        return json(res, 200, networkEntries(readText(path.join(art, 'network.jsonl')), proxyLog));
      }
      return json(res, 405, { error: 'method not allowed' });
    }
    if (sub === 'approve' || sub === 'reject') {
      await store.decide(id, parseJsonBody(await readBody(req)), sub);
      return json(res, 200, { ok: true });
    }
    if (sub === 'cancel') return json(res, 200, { state: (await store.cancel(id)).state });
    if (sub === 'rerun') return json(res, 201, { run_id: (await store.rerun(id)).run_id });
    return json(res, 404, { error: 'not found' });
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const allowed = deps.allowedHosts();
    if (!hostAllowed(req.headers.host, allowed))
      return json(res, 421, {
        error: 'misdirected request',
        hint: `This console answers to: ${allowed.join(', ')}. To open it under another name, add that name to UI_ALLOWED_HOSTS and restart it.`,
      });
    const guard = mutationGuard(req.method, req.headers, allowed);
    if (guard !== 'ok') return json(res, 403, { error: guard === 'bad-origin' ? 'origin not allowed' : 'content type not allowed' });
    if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });

    const get = req.method === 'GET';
    let p: string;
    try {
      p = new URL(req.url ?? '/', 'http://ui').pathname;
    } catch {
      throw new HttpError(400, 'invalid request URL');
    }

    if (p === '/api/runs') return get ? json(res, 200, await store.list()) : json(res, 201, await createRun(req));
    if (p === '/api/models' && get) return json(res, 200, { models: models() });
    if (p === '/api/secrets' && get) return json(res, 200, { secrets: secretNames() });
    if (p === '/api/health' && get) return json(res, 200, { ok: true });
    const run = /^\/api\/runs\/([^/]+)(?:\/(approve|reject|cancel|rerun|events|screenshots|network|evidence\.zip))?$/.exec(p);
    if (run) return runRoute(req, res, run[1], run[2]);
    if (p.startsWith('/api/') || !get) return json(res, 404, { error: 'not found' });

    const rawPath = (req.url ?? '/').split('?')[0];
    if (rawPath.startsWith('/artifacts/'))
      return serveArtifact(req, res, deps.artifactsDir, rawPath.slice('/artifacts/'.length).split('/'));
    return serveSpa(req, res, deps.uiDist, p);
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await route(req, res);
    } catch (err) {
      if (res.headersSent) return void res.destroy();
      const code = err instanceof HttpError ? err.code : err instanceof FormError || err instanceof MultipartError ? 400 : 500;
      json(res, code, { error: errorText(err) });
    }
  };
}
