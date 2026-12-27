import { useState } from 'react';
import { SHORTCUTS, setShortcutsEnabled, shortcutsEnabled } from '../lib/keys.ts';
import { Modal } from './Modal.tsx';

export function KeyHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [enabled, setEnabled] = useState(shortcutsEnabled);
  return (
    <Modal open={open} onClose={onClose} label="Keyboard shortcuts" className="keyhelp">
      <header className="panel-head">
        <h2>Keyboard shortcuts</h2>
        <div className="panel-actions">
          <button type="button" className="btn ghost small" onClick={onClose}>
            Close
          </button>
        </div>
      </header>
      <table className={enabled ? undefined : 'off'}>
        <tbody>
          {SHORTCUTS.map((s) => (
            <tr key={s.keys}>
              <td className="key-k">
                <kbd>{s.keys}</kbd>
              </td>
              <td className="key-what">{s.what}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <label className="check keyhelp-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            setShortcutsEnabled(e.target.checked);
            setEnabled(e.target.checked);
          }}
        />
        Enable single-key shortcuts
      </label>
    </Modal>
  );
}
