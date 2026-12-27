import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewRun } from './NewRun.tsx';

describe('NewRun', () => {
  let sent: FormData | null;
  beforeEach(() => {
    sent = null;
    window.location.hash = '#/new';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/models') return new Response(JSON.stringify({ models: ['anthropic/claude-opus-5-5', 'stub'] }));
        if (url === '/api/secrets') return new Response(JSON.stringify({ secrets: ['TEST_USER_EMAIL', 'TEST_USER_PASSWORD'] }));
        sent = init?.body as FormData;
        return new Response(JSON.stringify({ run_id: '20261031-120000-abcd' }), { status: 201 });
      }),
    );
  });
  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    window.location.hash = '';
  });

  it('keeps the e2e field contract and submits the multipart form', async () => {
    const v = render(<NewRun />);
    const q = <T extends Element>(sel: string) => v.container.querySelector(sel) as T;
    await waitFor(() => expect(q<HTMLSelectElement>('#f-model').value).toBe('anthropic/claude-opus-5-5'));
    fireEvent.change(q('#f-model'), { target: { value: 'stub' } });
    expect(q('#f-model option[value="stub"]')).not.toBeNull();
    fireEvent.change(q('#f-title'), { target: { value: 'UI e2e blog' } });
    fireEvent.change(q('#f-instructions'), { target: { value: 'post a blog' } });
    fireEvent.change(q('#f-start'), { target: { value: 'http://app.test/admin/login' } });
    fireEvent.change(q('#f-hosts'), { target: { value: 'app.test:80' } });
    fireEvent.change(q('#f-stub'), { target: { value: '{"turns":[]}' } });
    const typeBox = q<HTMLInputElement>('[data-cred="TEST_USER_EMAIL:email"]');
    expect(typeBox.disabled).toBe(true);
    fireEvent.click(q('[data-cred="TEST_USER_EMAIL"]'));
    // Enabled credential with no input type blocks submit.
    expect(q<HTMLButtonElement>('button[type="submit"]').disabled).toBe(true);
    fireEvent.click(typeBox);
    fireEvent.click(q('#f-review'));
    expect(v.getByText('manual approval')).toBeTruthy();
    expect(v.getByText('http://app.test')).toBeTruthy();
    expect(v.container.querySelectorAll('button[type="submit"]')).toHaveLength(1);
    await act(async () => fireEvent.keyDown(q('#f-instructions'), { key: 'Enter', metaKey: true }));
    await waitFor(() => expect(window.location.hash).toBe('#/run/20261031-120000-abcd'));
    const fd = sent as unknown as FormData;
    expect(fd.get('title')).toBe('UI e2e blog');
    expect(fd.get('model')).toBe('stub');
    expect(fd.get('allowed_hosts')).toBe('app.test:80');
    expect(fd.get('review_plan')).toBe('true');
    expect(fd.get('network')).toBe('limited');
    expect(JSON.parse(String(fd.get('credentials')))).toEqual([{ name: 'TEST_USER_EMAIL', input_types: ['email'] }]);
    expect(fd.get('stub_script')).toBe('{"turns":[]}');
  });

  it('rejects an invalid stub script before posting', async () => {
    const v = render(<NewRun />);
    const q = <T extends Element>(sel: string) => v.container.querySelector(sel) as T;
    await waitFor(() => expect(q<HTMLSelectElement>('#f-model').value).toBe('anthropic/claude-opus-5-5'));
    fireEvent.change(q('#f-model'), { target: { value: 'stub' } });
    fireEvent.change(q('#f-instructions'), { target: { value: 'x' } });
    fireEvent.change(q('#f-start'), { target: { value: 'http://app.test/' } });
    fireEvent.change(q('#f-stub'), { target: { value: '{nope' } });
    fireEvent.submit(q('form'));
    expect(v.getByRole('alert').textContent).toBe('Stub script must be valid JSON.');
    expect(sent).toBeNull();
  });

  const fill = async (v: ReturnType<typeof render>) => {
    const q = <T extends Element>(sel: string) => v.container.querySelector(sel) as T;
    await waitFor(() => expect(q<HTMLSelectElement>('#f-model').value).toBe('anthropic/claude-opus-5-5'));
    fireEvent.change(q('#f-model'), { target: { value: 'stub' } });
    fireEvent.change(q('#f-instructions'), { target: { value: 'long brief' } });
    fireEvent.change(q('#f-start'), { target: { value: 'http://app.test/' } });
    return q;
  };

  it('marks and focuses the invalid field, and does not post', async () => {
    const v = render(<NewRun />);
    const q = await fill(v);
    fireEvent.change(q('#f-origins'), { target: { value: 'sso.example' } });
    fireEvent.submit(q('form'));
    expect(document.activeElement).toBe(q('#f-origins'));
    expect(q('#f-origins').getAttribute('aria-invalid')).toBe('true');
    expect(q('#f-origins-error').textContent).toContain('sso.example');
    expect(sent).toBeNull();
    fireEvent.change(q('#f-origins'), { target: { value: 'https://sso.example' } });
    expect(q('#f-origins-error')).toBeNull();
  });

  it('keeps an unsent form when the page is left, and drops it once sent', async () => {
    const first = render(<NewRun />);
    const q1 = await fill(first);
    fireEvent.click(q1('[data-cred="TEST_USER_EMAIL"]'));
    fireEvent.click(q1('[data-cred="TEST_USER_EMAIL:email"]'));
    first.unmount();
    const second = render(<NewRun />);
    const q2 = <T extends Element>(sel: string) => second.container.querySelector(sel) as T;
    expect(q2<HTMLTextAreaElement>('#f-instructions').value).toBe('long brief');
    await waitFor(() => expect(q2<HTMLInputElement>('[data-cred="TEST_USER_EMAIL:email"]').checked).toBe(true));
    await act(async () => fireEvent.submit(q2('form')));
    await waitFor(() => expect(window.location.hash).toBe('#/run/20261031-120000-abcd'));
    second.unmount();
    const third = render(<NewRun />);
    expect(third.container.querySelector<HTMLTextAreaElement>('#f-instructions')?.value).toBe('');
  });

  it('does not navigate when the answer comes after the page was left', async () => {
    let answer: (r: Response) => void = () => {};
    const v = render(<NewRun />);
    const q = await fill(v);
    vi.stubGlobal('fetch', () => new Promise<Response>((res) => (answer = res)));
    fireEvent.submit(q('form'));
    v.unmount();
    window.location.hash = '#/';
    await act(async () => answer(new Response(JSON.stringify({ run_id: '20261031-120000-abcd' }), { status: 201 })));
    expect(window.location.hash).toBe('#/');
  });

  it('lists files with their size, checks the limits and removes one file', async () => {
    const v = render(<NewRun />);
    const q = await fill(v);
    const big = new File(['x'], 'big.bin');
    Object.defineProperty(big, 'size', { value: 26 * 1024 * 1024 });
    Object.defineProperty(q('#f-assets'), 'files', { value: [new File(['hello'], 'hero.png'), big] });
    fireEvent.change(q('#f-assets'));
    expect(v.getByText('5 B')).toBeTruthy();
    expect(q('#f-assets-error').textContent).toContain('big.bin is 26.0 MB');
    fireEvent.click(v.getByLabelText('Remove big.bin'));
    expect(q('#f-assets-error')).toBeNull();
    await act(async () => fireEvent.submit(q('form')));
    expect((sent as unknown as FormData).getAll('assets')).toHaveLength(1);
  });

  it('will not start while files of a restored draft are missing', async () => {
    const first = render(<NewRun />);
    const q1 = await fill(first);
    Object.defineProperty(q1('#f-assets'), 'files', { value: [new File(['a'], 'a.png'), new File(['b'], 'b.png')] });
    fireEvent.change(q1('#f-assets'));
    first.unmount();
    const v = render(<NewRun />);
    const q = <T extends Element>(sel: string) => v.container.querySelector(sel) as T;
    await waitFor(() => expect(q<HTMLSelectElement>('#f-model').value).toBe('stub'));
    fireEvent.submit(q('form'));
    expect(q('#f-assets-error').textContent).toBe('Select these files again or remove them: a.png, b.png.');
    expect(sent).toBeNull();
    fireEvent.click(v.getByLabelText('Remove a.png'));
    expect(q('#f-assets-error').textContent).toContain('them: b.png.');
    fireEvent.click(v.getByLabelText('Remove b.png'));
    expect(q('#f-assets-error')).toBeNull();
    await act(async () => fireEvent.submit(q('form')));
    expect((sent as unknown as FormData).getAll('assets')).toHaveLength(0);
  });

  it('says that models failed to load, blocks submit, and recovers on Retry', async () => {
    const ok = globalThis.fetch;
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    const v = render(<NewRun />);
    await waitFor(() => expect(v.getByText(/Could not load the models/)).toBeTruthy());
    expect(v.getByText(/Could not load the credentials/)).toBeTruthy();
    expect(v.queryByText(/No credentials/)).toBeNull();
    const submit = v.container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    vi.stubGlobal('fetch', ok);
    fireEvent.click(v.getAllByText('Retry')[0] as HTMLElement);
    await waitFor(() => expect(submit.disabled).toBe(false));
  });
});
