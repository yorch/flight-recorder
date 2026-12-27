import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { HttpError } from '../http-util.ts';

interface Entry {
  file: string;
  name: Buffer;
  size: number;
  crc: number;
  offset: number;
}

const LOCAL_BYTES = 30;
const CENTRAL_BYTES = 46;
const END_BYTES = 22;
const DOS_DATE = 0x21; // 1980-01-01: the run's own times are in run.json
const UTF8_NAMES = 0x800;
const MAX_ZIP_BYTES = 0xffff_ffff; // past this a zip needs the zip64 extension

/** Regular files below `dir`, as relative paths. Links are left out: a run could point one anywhere. */
function filesUnder(dir: string, sub = ''): string[] {
  return fs
    .readdirSync(path.join(dir, sub), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => {
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) return filesUnder(dir, rel);
      return e.isFile() ? [rel] : [];
    });
}

async function measure(file: string): Promise<{ size: number; crc: number }> {
  let size = 0;
  let crc = 0;
  for await (const chunk of fs.createReadStream(file) as AsyncIterable<Buffer>) {
    size += chunk.length;
    crc = zlib.crc32(chunk, crc);
  }
  return { size, crc };
}

/** The fields that a local header and its central directory record have in common, from "version needed" on. */
function writeCommon(b: Buffer, at: number, e: Entry): void {
  b.writeUInt16LE(20, at);
  b.writeUInt16LE(UTF8_NAMES, at + 2);
  b.writeUInt16LE(DOS_DATE, at + 8); // method (stored) and time stay 0
  b.writeUInt32LE(e.crc, at + 10);
  b.writeUInt32LE(e.size, at + 14);
  b.writeUInt32LE(e.size, at + 18);
  b.writeUInt16LE(e.name.length, at + 22);
}

function localHeader(e: Entry): Buffer {
  const b = Buffer.alloc(LOCAL_BYTES);
  b.writeUInt32LE(0x04034b50, 0);
  writeCommon(b, 4, e);
  return Buffer.concat([b, e.name]);
}

function centralRecord(e: Entry): Buffer {
  const b = Buffer.alloc(CENTRAL_BYTES);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(20, 4);
  writeCommon(b, 6, e);
  b.writeUInt32LE(e.offset, 42);
  return Buffer.concat([b, e.name]);
}

function endRecord(count: number, size: number, offset: number): Buffer {
  const b = Buffer.alloc(END_BYTES);
  b.writeUInt32LE(0x06054b50, 0);
  b.writeUInt16LE(count, 8);
  b.writeUInt16LE(count, 10);
  b.writeUInt32LE(size, 12);
  b.writeUInt32LE(offset, 16);
  return b;
}

/**
 * Sends every file of a finished run as `<name>.zip`, stored without compression: video and PNG do not
 * shrink. Files are read twice (checksum, then content), so that memory use does not grow with the run.
 */
export async function sendZip(res: ServerResponse, dir: string, name: string): Promise<void> {
  let files: string[] = [];
  try {
    files = filesUnder(dir);
  } catch {
    /* no artifact directory: nothing to send */
  }
  if (!files.length) throw new HttpError(404, 'this run has no files');

  const entries: Entry[] = [];
  let offset = 0;
  for (const rel of files) {
    const file = path.join(dir, rel);
    const e = { file, name: Buffer.from(`${name}/${rel}`), ...(await measure(file)), offset };
    offset += LOCAL_BYTES + e.name.length + e.size;
    entries.push(e);
  }
  const directory = Buffer.concat(entries.map(centralRecord));
  const total = offset + directory.length + END_BYTES;
  if (total > MAX_ZIP_BYTES || entries.length > 0xffff)
    throw new HttpError(413, 'this run is too large for one zip file; download the files one by one');

  async function* body() {
    for (const e of entries) {
      yield localHeader(e);
      if (e.size) yield* fs.createReadStream(e.file, { end: e.size - 1 }) as AsyncIterable<Buffer>;
    }
    yield directory;
    yield endRecord(entries.length, directory.length, offset);
  }
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-length': total,
    'content-disposition': `attachment; filename="${name}.zip"`,
    'x-content-type-options': 'nosniff',
  });
  await pipeline(body, res).catch(() => res.destroy()); // the client left, or a file became unreadable
}
