import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Banner } from '../components/Panel.tsx';
import { apiPostForm, errorText } from '../lib/api.ts';
import { readDraft, writeDraft } from '../lib/draft.ts';
import { useMounted, usePageTitle, useResource } from '../lib/hooks.ts';
import {
  emptyForm,
  FIELDS,
  type FieldErrors,
  INPUT_TYPES,
  isDirty,
  isStub,
  MAX_FILE_BYTES,
  MAX_FILES,
  type NetworkPreset,
  originOf,
  type RunFormState,
  splitList,
  toFormData,
  validateForm,
} from '../lib/newRun.ts';
import { nav } from '../lib/router.ts';
import { fmtBytes } from '../lib/status.ts';

const NETWORK_HINTS: Record<NetworkPreset, string> = {
  limited: 'The browser reaches only the start URL and the extra sites and hosts listed below.',
  full: 'Pages may load from any public site, but the test may still only open the start URL and the extra origins below. Private and local addresses stay blocked unless you list them.',
  offline: 'The browser reaches nothing, not even the start URL, so the start page will not load. Use this only to test that.',
};
const NETWORK_LABEL: Record<NetworkPreset, string> = { limited: 'Limited', full: 'Full', offline: 'Offline' };
const DRAFT = 'new-run';

interface Draft {
  form: RunFormState;
  /** Files cannot be stored; their names are kept so the form can ask for them again. */
  files: string[];
}

function Section({ n, title, hint, children }: { n: string; title: string; hint: string; children: ReactNode }) {
  return (
    <fieldset className="brief-section">
      <legend>
        <span className="brief-n">{n}</span>
        {title}
      </legend>
      <p className="hint">{hint}</p>
      {children}
    </fieldset>
  );
}

function Pre({ k, v, tone }: { k: string; v: ReactNode; tone?: string }) {
  return (
    <div className="pre-row" data-tone={tone}>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </div>
  );
}

function LoadError({ what, error, retry }: { what: string; error: string; retry: () => void }) {
  return (
    <p className="field-error" role="alert">
      Could not load the {what}. {error}{' '}
      <button type="button" className="link-btn" onClick={retry}>
        Retry
      </button>
    </p>
  );
}

/** §16.3 new-run form → multipart POST /api/runs (§16.2), with a live preflight summary. */
export function NewRun() {
  usePageTitle('New run');
  const [restored] = useState(() => readDraft<Draft>(DRAFT));
  const [f, setF] = useState<RunFormState>(() => ({ ...emptyForm(), ...restored?.form }));
  const [files, setFiles] = useState<File[]>([]);
  const [lostFiles, setLostFiles] = useState(restored?.files ?? []);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const form = useRef<HTMLFormElement | null>(null);
  const submitted = useRef(false);
  const mounted = useMounted();
  const models = useResource<{ models: string[] }>('/api/models');
  const secrets = useResource<{ secrets: string[] }>('/api/secrets');

  const set = (patch: Partial<RunFormState>) => setF((cur) => ({ ...cur, ...patch }));
  /** Clears a field's error as soon as it is edited; the next submit checks again. */
  const edit = (id: (typeof FIELDS)[number], patch: Partial<RunFormState>) => {
    set(patch);
    setErrors(({ [id]: _, ...rest }) => rest);
  };

  const modelList = models.data?.models ?? [];
  // A restored model may be gone (key removed). Without a choice, the first real model is preselected; `stub` only when no key exists.
  const model = modelList.includes(f.model) ? f.model : (modelList.find((m) => !isStub(m)) ?? modelList[0] ?? '');
  const values = { ...f, model };
  const secretNames = secrets.data?.secrets ?? [];
  const creds = Object.fromEntries(Object.entries(f.creds).filter(([name]) => secretNames.includes(name)));
  const stub = isStub(model);
  const dirty = isDirty(f) || files.length > 0;

  useEffect(() => {
    if (submitted.current) return;
    const names = [...lostFiles, ...files.map((x) => x.name)];
    writeDraft(DRAFT, isDirty(f) || names.length ? { form: f, files: names } : null);
  }, [f, files, lostFiles]);

  const checkFiles = (next: File[], lost: string[]) => {
    const problem = validateForm(values, next, lost)['f-assets'];
    setErrors(({ 'f-assets': _, ...rest }) => (problem ? { ...rest, 'f-assets': problem } : rest));
  };
  const addFiles = (list: FileList | null) => {
    const added = [...(list ?? [])];
    const names = new Set(added.map((x) => x.name));
    const next = [...files.filter((x) => !names.has(x.name)), ...added];
    const lost = lostFiles.filter((n) => !names.has(n));
    setFiles(next);
    setLostFiles(lost);
    checkFiles(next, lost);
  };
  const dropLost = (lost: string[]) => {
    setLostFiles(lost);
    checkFiles(files, lost);
    document.getElementById('f-assets')?.focus();
  };

  const clear = () => {
    setF(emptyForm());
    setFiles([]);
    setLostFiles([]);
    setErrors({});
    setSubmitError(null);
    document.getElementById('f-title')?.focus();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setSubmitError(null);
    const found = validateForm(values, files, lostFiles);
    setErrors(found);
    const first = FIELDS.find((id) => found[id]);
    if (first) {
      document.getElementById(first)?.focus();
      return;
    }
    setBusy(true);
    try {
      const res = await apiPostForm<{ run_id: string }>('/api/runs', toFormData(values, creds, files));
      submitted.current = true;
      writeDraft(DRAFT, null);
      if (mounted.current) nav(`/run/${res.run_id}`);
    } catch (err) {
      setSubmitError(errorText(err));
      setBusy(false);
    }
  };

  // Cmd/Ctrl+Enter submits from anywhere in the brief.
  const onKey = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      form.current?.requestSubmit();
    }
  };

  const chosenCreds = Object.entries(creds);
  const missingTypes = chosenCreds.filter(([, types]) => types.length === 0).map(([name]) => name);
  const startOrigin = originOf(f.startUrl);
  const extraHosts = splitList(f.hosts).length;
  const extraOrigins = splitList(f.origins).length;
  const allowlist = {
    limited: `start + ${extraOrigins} origin(s) + ${extraHosts} host(s)`,
    full: `all public sites${extraOrigins + extraHosts ? ` + ${extraOrigins + extraHosts} listed` : ''}`,
    offline: 'n/a',
  }[f.network];
  const problems = Object.values(errors);

  /** aria wiring of a field with its error (and hint, if any). */
  const aria = (id: (typeof FIELDS)[number], hintId?: string) => ({
    id,
    'aria-invalid': errors[id] ? true : undefined,
    'aria-describedby': [errors[id] && `${id}-error`, hintId].filter(Boolean).join(' ') || undefined,
  });
  const fieldError = (id: (typeof FIELDS)[number]) =>
    errors[id] && (
      <p id={`${id}-error`} className="field-error">
        {errors[id]}
      </p>
    );

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <p className="eyebrow">Mission brief</p>
          <h1 tabIndex={-1}>New run</h1>
          <p className="lede">Describe the goal. The agent plans, drives a sandboxed browser, and the harness decides the verdict.</p>
        </div>
      </header>
      <div className="brief">
        <form ref={form} onSubmit={submit} onKeyDown={onKey} className="brief-form" noValidate>
          <Section n="01" title="Test goal" hint="Be specific about the actions and what a successful result looks like.">
            <div className="field">
              <label htmlFor="f-title">Title</label>
              <input id="f-title" value={f.title} onChange={(e) => set({ title: e.target.value })} placeholder="short label (optional)" />
            </div>
            <div className="field">
              <label htmlFor="f-instructions">Instructions</label>
              <textarea
                {...aria('f-instructions', 'instructions-hint')}
                required
                rows={6}
                value={f.instructions}
                onChange={(e) => edit('f-instructions', { instructions: e.target.value })}
                placeholder="What the agent should do and verify"
              />
              {fieldError('f-instructions')}
              <p id="instructions-hint" className="hint">
                Include the workflow, expected results, and any conditions the agent should verify.
              </p>
            </div>
            <div className="grid2">
              <div className="field">
                <label htmlFor="f-start">Start URL</label>
                <input
                  {...aria('f-start')}
                  required
                  type="url"
                  className="mono"
                  value={f.startUrl}
                  onChange={(e) => edit('f-start', { startUrl: e.target.value })}
                  placeholder="https://…"
                />
                {fieldError('f-start')}
              </div>
              <div className="field">
                <label htmlFor="f-model">Model</label>
                <select
                  {...aria('f-model')}
                  required
                  className="mono"
                  disabled={!models.data}
                  value={model}
                  onChange={(e) => edit('f-model', { model: e.target.value })}
                >
                  {modelList.map((m) => (
                    <option key={m} value={m}>
                      {m === 'stub' ? 'stub (test only, no AI)' : m}
                    </option>
                  ))}
                  {!models.data && <option value="">{models.error ? 'Not available' : 'Loading models…'}</option>}
                </select>
                {models.error && !models.data && <LoadError what="models" error={models.error} retry={models.retry} />}
                {fieldError('f-model')}
              </div>
            </div>
            {stub && (
              <div className="field">
                <label htmlFor="f-stub">Stub script (JSON)</label>
                <textarea
                  {...aria('f-stub')}
                  rows={6}
                  className="mono"
                  value={f.stubScript}
                  onChange={(e) => edit('f-stub', { stubScript: e.target.value })}
                  placeholder='{"turns":[…]}; empty uses a trivial done script'
                />
                {fieldError('f-stub')}
              </div>
            )}
          </Section>

          <Section n="02" title="Access" hint="Credentials are bound to input types: the agent can only type a secret into those fields.">
            {secrets.error && !secrets.data ? (
              <LoadError what="credentials" error={secrets.error} retry={secrets.retry} />
            ) : !secrets.data ? (
              <p className="hint">Loading credentials…</p>
            ) : secretNames.length === 0 ? (
              <p className="hint">No credentials in ./secrets.</p>
            ) : (
              <div className="table-wrap cred-wrap">
                <table className="cred-matrix" aria-label="Credentials">
                  <thead>
                    <tr>
                      <th>Secret</th>
                      {INPUT_TYPES.map((t) => (
                        <th key={t}>{t}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {secretNames.map((name) => {
                      const types = creds[name];
                      return (
                        <tr key={name} className={types ? 'on' : ''}>
                          <td>
                            <label className="check mono">
                              <input
                                type="checkbox"
                                data-cred={name}
                                checked={types !== undefined}
                                onChange={(e) => {
                                  const { [name]: _, ...rest } = f.creds;
                                  set({ creds: e.target.checked ? { ...rest, [name]: [] } : rest });
                                }}
                              />
                              {name}
                            </label>
                          </td>
                          {INPUT_TYPES.map((t) => (
                            <td key={t}>
                              <input
                                type="checkbox"
                                aria-label={`${name} may fill ${t} fields`}
                                data-cred={`${name}:${t}`}
                                disabled={!types}
                                checked={types?.includes(t) ?? false}
                                onChange={(e) =>
                                  set({
                                    creds: {
                                      ...f.creds,
                                      [name]: [...(types ?? []).filter((x) => x !== t), ...(e.target.checked ? [t] : [])],
                                    },
                                  })
                                }
                              />
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {missingTypes.length > 0 && <p className="hint warn">Select at least one input type for: {missingTypes.join(', ')}</p>}
            <div className="field">
              <label htmlFor="f-network">Network access</label>
              <select
                id="f-network"
                aria-describedby="network-hint"
                value={f.network}
                onChange={(e) => set({ network: e.target.value as NetworkPreset })}
              >
                <option value="limited">Limited: listed sites only (default)</option>
                <option value="full">Full: all public sites</option>
                <option value="offline">Offline: nothing</option>
              </select>
              <p id="network-hint" className={f.network === 'offline' ? 'hint warn' : 'hint'}>
                {NETWORK_HINTS[f.network]}
              </p>
            </div>
            <div className="grid2">
              <div className="field">
                <label htmlFor="f-hosts">Extra allowed hosts</label>
                <input
                  {...aria('f-hosts', 'hosts-hint')}
                  className="mono"
                  value={f.hosts}
                  onChange={(e) => edit('f-hosts', { hosts: e.target.value })}
                  placeholder="host:port, host2:443"
                />
                {fieldError('f-hosts')}
                <p id="hosts-hint" className="hint">
                  Servers the pages of the test load from, such as a CDN or an API. The port is 443 if you leave it out.
                </p>
              </div>
              <div className="field">
                <label htmlFor="f-origins">Extra allowed origins</label>
                <input
                  {...aria('f-origins', 'origins-hint')}
                  className="mono"
                  value={f.origins}
                  onChange={(e) => edit('f-origins', { origins: e.target.value })}
                  placeholder="https://app.example"
                />
                {fieldError('f-origins')}
                <p id="origins-hint" className="hint">
                  Other sites the test may open, such as a sign-in page. The start URL is always allowed.
                </p>
              </div>
            </div>
          </Section>

          <Section n="03" title="Execution" hint="Leave budgets empty to use platform defaults. Upload any files the test needs.">
            <div className="grid2">
              <div className="field">
                <label htmlFor="f-steps">Max steps</label>
                <input
                  {...aria('f-steps')}
                  type="number"
                  min={1}
                  className="mono"
                  value={f.maxSteps}
                  onChange={(e) => edit('f-steps', { maxSteps: e.target.value })}
                  placeholder="default"
                />
                {fieldError('f-steps')}
              </div>
              <div className="field">
                <label htmlFor="f-timeout">Timeout (s)</label>
                <input
                  {...aria('f-timeout')}
                  type="number"
                  min={1}
                  className="mono"
                  value={f.timeoutS}
                  onChange={(e) => edit('f-timeout', { timeoutS: e.target.value })}
                  placeholder="default"
                />
                {fieldError('f-timeout')}
              </div>
            </div>
            <div className="field">
              <label htmlFor="f-assets">Files for the test</label>
              <input
                {...aria('f-assets', 'assets-hint')}
                type="file"
                multiple
                onChange={(e) => {
                  addFiles(e.target.files);
                  e.target.value = ''; // the list below is the selection; allow picking the same file again
                }}
              />
              {fieldError('f-assets')}
              <p id="assets-hint" className="hint">
                Up to {MAX_FILES} files, {fmtBytes(MAX_FILE_BYTES)} each.
              </p>
              {lostFiles.length > 0 && (
                <>
                  <p className="hint warn">
                    Your draft had these files, but the browser does not keep them. Select them again, or remove them.{' '}
                    {lostFiles.length > 1 && (
                      <button type="button" className="link-btn" onClick={() => dropLost([])}>
                        Remove all
                      </button>
                    )}
                  </p>
                  <ul className="file-list" aria-label="Files to select again">
                    {lostFiles.map((name) => (
                      <li key={name}>
                        <span className="mono wrap-any">{name}</span>
                        <span className="cell-sub">not selected</span>
                        <button
                          type="button"
                          className="btn ghost small"
                          aria-label={`Remove ${name}`}
                          onClick={() => dropLost(lostFiles.filter((n) => n !== name))}
                        >
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {files.length > 0 && (
                <ul className="file-list" aria-label="Selected files">
                  {files.map((x) => (
                    <li key={x.name}>
                      <span className="mono wrap-any">{x.name}</span>
                      <span className="mono cell-sub">{fmtBytes(x.size)}</span>
                      <button
                        type="button"
                        className="btn ghost small"
                        aria-label={`Remove ${x.name}`}
                        onClick={() => {
                          const next = files.filter((y) => y !== x);
                          setFiles(next);
                          checkFiles(next, lostFiles);
                          document.getElementById('f-assets')?.focus();
                        }}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <label className="check gate">
              <input id="f-review" type="checkbox" checked={f.reviewPlan} onChange={(e) => set({ reviewPlan: e.target.checked })} />
              <span className="gate-text">
                <strong>Review plan before executing</strong>
                <span className="hint">
                  The run pauses after planning until you approve or reject the plan. After 30 minutes without an answer it is cancelled.
                </span>
              </span>
            </label>
          </Section>

          {(submitError || problems.length > 0) && <Banner tone="bad">{submitError ?? problems.join(' ')}</Banner>}
          <div className="form-actions">
            <button className="btn primary" type="submit" disabled={busy || !models.data || missingTypes.length > 0}>
              {busy ? 'Submitting…' : 'Start run'}
            </button>
            <a className="btn ghost" href="#/">
              Back to runs
            </a>
            {dirty && (
              <button type="button" className="btn ghost" onClick={clear}>
                Clear form
              </button>
            )}
            <span className="hint">
              <kbd>Ctrl</kbd>/<kbd>Cmd</kbd> + <kbd>Enter</kbd> to start
            </span>
          </div>
        </form>

        <aside className="preflight" aria-label="Preflight summary">
          <h2>Preflight</h2>
          <dl>
            <Pre k="title" v={f.title.trim() || '(from plan)'} />
            <Pre k="model" v={model || '—'} />
            <Pre k="start" v={startOrigin || (f.startUrl ? 'invalid URL' : '—')} tone={f.startUrl && !startOrigin ? 'bad' : undefined} />
            <Pre k="network" v={NETWORK_LABEL[f.network]} tone={f.network === 'full' ? 'warn' : undefined} />
            <Pre k="allowlist" v={allowlist} />
            <Pre
              k="secrets"
              v={chosenCreds.length ? chosenCreds.map(([name, types]) => `${name}[${types.join(',') || '?'}]`).join(' ') : 'none'}
              tone={missingTypes.length ? 'bad' : undefined}
            />
            <Pre k="max steps" v={f.maxSteps || 'default'} />
            <Pre k="timeout" v={f.timeoutS ? `${f.timeoutS}s` : 'default'} />
            <Pre
              k="files"
              v={files.length ? files.map((x) => `${x.name} (${fmtBytes(x.size)})`).join(', ') : 'none'}
              tone={errors['f-assets'] ? 'bad' : undefined}
            />
            <Pre k="plan gate" v={f.reviewPlan ? 'manual approval' : 'auto-approve'} tone={f.reviewPlan ? 'warn' : undefined} />
            {stub && <Pre k="stub" v={f.stubScript.trim() ? `${f.stubScript.length} chars` : 'trivial done'} />}
          </dl>
          <p className="hint">
            Recorded: screen video, event timeline, screenshots, transcript and network. The harness, not the agent, decides pass/fail.
          </p>
        </aside>
      </div>
    </div>
  );
}
