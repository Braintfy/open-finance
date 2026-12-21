// PURPOSE: Random-access reader for the private ZIP/ZIP64 layout emitted by ExportZip. No extraction or uploads.
import type { FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import { checksum, maxArchiveBytes, zipEnd } from './zip';
import { ExportIssue } from './types';

const inflate = promisify(inflateRaw);
const megabyte = 1024 * 1024;
export function ensureArchive(condition: unknown): asserts condition {
  if (!condition) throw new ExportIssue('Не удалось проверить сохранённую версию. Исходный архив остаётся в истории.', 422);
}
export type Entry = {
  name: string; size: number; length: number; start: number; crc: number; method: number;
};

async function read(file: FileHandle, at: number, size: number) {
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(buffer, offset, size - offset, at + offset);
    ensureArchive(bytesRead);
    offset += bytesRead;
  }
  return buffer;
}

// This reader supports only single-disk archives from our writer, including the exact end records.
export async function directory(file: FileHandle, size: number) {
  ensureArchive(size > 98 && size <= maxArchiveBytes);
  const tail = await read(file, size - 98, 98);
  const end = tail.subarray(76);
  let entries = end.readUInt16LE(10), bytes = end.readUInt32LE(12), at = end.readUInt32LE(16);
  if (entries === 0xffff || bytes === 0xffffffff || at === 0xffffffff) {
    entries = Number(tail.readBigUInt64LE(32));
    bytes = Number(tail.readBigUInt64LE(40));
    at = Number(tail.readBigUInt64LE(48));
  }
  ensureArchive(entries > 0 && entries <= 200_000 && bytes <= 48 * megabyte && at < size);
  const footer = zipEnd(entries, bytes, at);
  ensureArchive(at + bytes + footer.length === size && tail.subarray(-footer.length).equals(footer));
  const data = await read(file, at, bytes);
  const out = new Map<string, Entry>();
  let offset = 0, nextLocal = 0;
  for (let i = 0; i < entries; i++) {
    const row = data.subarray(offset);
    ensureArchive(row.length >= 46 && row.readUInt32LE() === 0x02014b50 && row.readUInt16LE(8) === 0x800);
    const n = row.readUInt16LE(28), extra = row.readUInt16LE(30);
    const width = 46 + n + extra;
    ensureArchive(n > 0 && n <= 180 && width <= row.length && !row.readUInt16LE(32) && !row.readUInt16LE(34));
    const name = row.toString('latin1', 46, 46 + n);
    ensureArchive(/^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.[a-z0-9]+$/.test(name) && !out.has(name));
    const method = row.readUInt16LE(10), crc = row.readUInt32LE(16);
    const length = row.readUInt32LE(20), sizePlain = row.readUInt32LE(24);
    ensureArchive(sizePlain <= 96 * megabyte && length <= 96 * megabyte &&
      ((method === 0 && sizePlain === length) || (method === 8 && sizePlain <= 64 * megabyte)));
    let local = row.readUInt32LE(42);
    if (local === 0xffffffff) {
      ensureArchive(extra === 12 && row.readUInt32LE(46 + n) === 0x00080001);
      local = Number(row.readBigUInt64LE(50 + n));
    } else ensureArchive(extra === 0);
    ensureArchive(local === nextLocal);
    const start = local + 30 + n;
    nextLocal = start + length;
    ensureArchive(nextLocal <= at);
    out.set(name, { name, size: sizePlain, length, start, crc, method });
    offset += width;
  }
  ensureArchive(offset === data.length && nextLocal === at);
  return out;
}

export async function verifyEntry(file: FileHandle, entry: Entry) {
  const { name, start, crc, method, length, size } = entry;
  const h = await read(file, start - 30 - name.length, 30 + name.length);
  ensureArchive(h.readUInt32LE() === 0x04034b50 && h.readUInt16LE(6) === 0x800 &&
    h.readUInt16LE(8) === method && h.readUInt32LE(14) === crc &&
    h.readUInt32LE(18) === length && h.readUInt32LE(22) === size &&
    h.readUInt16LE(26) === name.length && h.readUInt16LE(28) === 0 && h.toString('latin1', 30) === name);
}

export async function readEntry(file: FileHandle, entry: Entry) {
  await verifyEntry(file, entry);
  const body = await read(file, entry.start, entry.length);
  const bytes = entry.method === 0 ? body : await inflate(body, { maxOutputLength: entry.size });
  ensureArchive(bytes.byteLength === entry.size && checksum(bytes) === entry.crc);
  return bytes;
}

export async function jsonEntry(file: FileHandle, entry: Entry | undefined, max = 8 * megabyte): Promise<unknown> {
  ensureArchive(entry && entry.name.endsWith('.json') && entry.size > 0 && entry.size <= max && entry.length <= max);
  try {
    return JSON.parse((await readEntry(file, entry)).toString('utf8'));
  } catch {
    throw new ExportIssue('Не удалось прочитать данные карточек в архиве.', 422);
  }
}
