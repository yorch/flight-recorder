import fs from 'node:fs';
import path from 'node:path';

// Readers for files another process may still be writing: absent or partial means "not yet".

export function readJsonFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** JSONL lines that parse; a partially written trailing line is skipped. */
export function readLines(file: string): unknown[] {
  const out: unknown[] = [];
  for (const line of (readText(file) ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* partially written trailing line */
    }
  }
  return out;
}

export function atomicWrite(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Files that actually exist in the run's artifact dir (top level, logs/, agent/), with sizes. */
export function listArtifacts(art: string): { file: string; bytes: number }[] {
  const out: { file: string; bytes: number }[] = [];
  for (const sub of ['', 'logs', 'agent']) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(art, sub));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const st = fs.statSync(path.join(art, sub, name), { throwIfNoEntry: false });
      if (st?.isFile()) out.push({ file: sub ? `${sub}/${name}` : name, bytes: st.size });
    }
  }
  return out;
}

/** Screenshot file names, oldest first; [] before the directory exists. */
export function listScreenshots(art: string): string[] {
  try {
    return fs
      .readdirSync(path.join(art, 'screenshots'), { withFileTypes: true })
      .filter((e) => e.isFile() && /^[A-Za-z0-9._-]+\.png$/i.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}
