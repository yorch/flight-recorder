import type { ReactNode } from 'react';
import { usePageTitle } from '../lib/hooks.ts';

export function NotFound({ title, children }: { title: string; children: ReactNode }) {
  usePageTitle(title);
  return (
    <div className="page">
      <div className="empty">
        <h1 tabIndex={-1}>{title}</h1>
        <p>{children}</p>
        <a className="btn primary" href="#/">
          Go to all runs
        </a>
      </div>
    </div>
  );
}
