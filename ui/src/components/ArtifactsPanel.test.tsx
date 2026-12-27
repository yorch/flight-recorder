import { cleanup, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactsPanel, EgressPanel } from './ArtifactsPanel.tsx';

describe('EgressPanel', () => {
  afterEach(cleanup);

  it("counts Chrome's own blocked traffic apart from the tested pages'", () => {
    const own = { host: 'www.google.com:443', count: 9, background: true as const };
    const v = render(<EgressPanel egress={{ allowed: 4, denied: [{ host: 'evil.test:80', count: 2 }, own] }} />);
    expect(v.getByText('4 allowed · 2 blocked')).toBeTruthy();
    expect(v.getByRole('table').textContent).not.toContain('google');
    expect(v.getByText('9 blocked requests by Chrome itself')).toBeTruthy();
    cleanup();
    const quiet = render(<EgressPanel egress={{ allowed: 4, denied: [own] }} />);
    expect(quiet.queryByRole('table')).toBeNull();
  });
});

describe('ArtifactsPanel', () => {
  afterEach(cleanup);

  it('shows an empty state and the in-progress hint when nothing exists yet', () => {
    const view = render(<ArtifactsPanel runId="r1" files={[]} terminal={false} />);
    expect(view.queryByRole('table')).toBeNull();
    expect(view.getByText(/No artifacts yet/)).toBeTruthy();
    expect(view.queryByRole('link')).toBeNull();
    expect(view.getByText(/Run in progress/)).toBeTruthy();
  });

  it('lists only files that exist, known ones with descriptions and sizes', () => {
    const view = render(
      <ArtifactsPanel
        runId="r1"
        files={[
          { file: 'run.json', bytes: 512 },
          { file: 'final.mp4', bytes: 3 * 1024 * 1024 },
          { file: 'status.json', bytes: 40 },
        ]}
        terminal
      />,
    );
    const links = within(view.getByRole('table'))
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(links).toEqual(['final.mp4', 'run.json', 'status.json']);
    expect(view.queryByText('report.html')).toBeNull();
    expect(view.getByText('3.0 MB')).toBeTruthy();
    expect(view.getByText('512 B')).toBeTruthy();
    expect(view.queryByText(/Run in progress/)).toBeNull();
    expect(view.getByRole('link', { name: /Download all/ }).getAttribute('href')).toBe('/api/runs/r1/evidence.zip');
    expect(view.getByText(/Check before you share/)).toBeTruthy();
    expect(view.getByRole('link', { name: 'final.mp4' }).getAttribute('href')).toBe('/artifacts/r1/final.mp4');
  });
});
