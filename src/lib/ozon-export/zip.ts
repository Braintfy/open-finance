// PURPOSE: Bounded, append-only ZIP64 archive. Store media as received, deflate UTF-8 text per entry.
// PKWARE APPNOTE 4.3.7, 4.3.12–16 and 4.5.3. No user-provided paths, descriptors or split volumes.
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const deflate = promisify(zlib.deflateRaw);
const u32 = 0xffffffff;
const perEntry = 64 * 1024 ** 2;
const maxEntries = 200_000;
export const maxArchiveBytes = 8 * 1024 ** 3;
export class ArchiveLimit extends Error {
  constructor() {
    super('Превышен лимит архива. Разделите товары и отзывы или отключите загрузку видео.');
  }
}

// Node 20 can lack zlib.crc32. Prefer the native implementation whenever present.
const table = Uint32Array.from({ length: 256 }, (_, x) => {
  for (let bit = 0; bit < 8; bit++) x = (x >>> 1) ^ (x & 1 ? 0xedb88320 : 0);
  return x;
});
export function checksum(bytes: Uint8Array) {
  if (zlib.crc32) return zlib.crc32(bytes);
  let value = u32;
  for (const b of bytes) value = (value >>> 8) ^ table[(value ^ b) & 255];
  return (value ^ u32) >>> 0;
}

export function zipEnd(count: number, length: number, start: number) {
  const large = count >= 65535 || start >= u32 || length >= u32;
  const out = Buffer.alloc(large ? 98 : 22);
  if (large) {
    out.writeUInt32LE(0x06064b50);
    out.writeBigUInt64LE(44n, 4);
    out.writeUInt16LE(45, 12);
    out.writeUInt16LE(45, 14);
    out.writeBigUInt64LE(BigInt(count), 24);
    out.writeBigUInt64LE(BigInt(count), 32);
    out.writeBigUInt64LE(BigInt(length), 40);
    out.writeBigUInt64LE(BigInt(start), 48);
    out.writeUInt32LE(0x07064b50, 56);
    out.writeBigUInt64LE(BigInt(start + length), 64);
    out.writeUInt32LE(1, 72);
  }
  const end = out.subarray(-22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Math.min(count, 65535), 8);
  end.writeUInt16LE(Math.min(count, 65535), 10);
  end.writeUInt32LE(Math.min(length, u32), 12);
  end.writeUInt32LE(Math.min(start, u32), 16);
  return out;
}

export class ExportZip {
  private names = new Set<string>();
  private directory: Buffer[] = [];
  private finished = false;
  private offset = 0;
  private readonly date = new Date();
  constructor(
    private readonly write: (chunk: Uint8Array) => Promise<void>,
    private readonly signal: AbortSignal,
    private readonly limit = maxArchiveBytes,
  ) {}
  get bytes() {
    return this.offset;
  }

  private async put(bytes: Uint8Array) {
    this.signal.throwIfAborted();
    if (this.offset + bytes.byteLength > this.limit) throw new ArchiveLimit();
    try {
      if (bytes.byteLength) await this.write(bytes);
    } catch (error) {
      this.finished = true;
      throw error;
    }
    this.offset += bytes.byteLength;
  }

  async add(path: string, content: string | Uint8Array) {
    if (
      this.finished ||
      path.length > 180 ||
      !/^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.[a-z0-9]+$/.test(path) ||
      /(?:^|\/)(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|\/)/.test(path) ||
      this.names.has(path)
    )
      throw new Error('Недопустимое имя файла в архиве.');
    if (this.names.size >= maxEntries) throw new ArchiveLimit();
    this.signal.throwIfAborted();
    const plain = typeof content === 'string' ? Buffer.from(content) : content;
    if (plain.length > (typeof content === 'string' ? perEntry : 96 * 1024 ** 2))
      throw new ArchiveLimit();
    const compress = typeof content === 'string' && plain.length >= 256;
    const data = compress ? await deflate(plain, { level: 3 }) : plain;
    const d = this.date;
    const local = Buffer.alloc(30 + path.length);
    const large = this.offset >= u32;
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(large ? 45 : 20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(compress ? 8 : 0, 8);
    local.writeUInt16LE(d.getHours() * 2048 + d.getMinutes() * 32 + (d.getSeconds() >> 1), 10);
    local.writeUInt16LE((d.getFullYear() - 1980) * 512 + (d.getMonth() + 1) * 32 + d.getDate(), 12);
    local.writeUInt32LE(checksum(plain), 14);
    local.writeUInt32LE(data.byteLength, 18);
    local.writeUInt32LE(plain.byteLength, 22);
    local.writeUInt16LE(path.length, 26);
    local.write(path, 30, 'ascii');

    const central = Buffer.alloc(46 + path.length + (large ? 12 : 0));
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(45, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(Math.min(u32, this.offset), 42);
    central.write(path, 46, 'ascii');
    if (large) {
      central.writeUInt16LE(12, 30);
      const extra = central.subarray(-12);
      extra.writeUInt16LE(1);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(this.offset), 4);
    }
    if (this.offset + local.length + data.length > this.limit) throw new ArchiveLimit();
    await this.put(local);
    await this.put(data);
    this.names.add(path);
    this.directory.push(central);
  }

  async close() {
    if (this.finished) throw new Error('Архив уже закрыт.');
    this.finished = true;
    const start = this.offset;
    const directory = Buffer.concat(this.directory);
    await this.put(directory);
    await this.put(zipEnd(this.names.size, directory.length, start));
    this.directory = [];
    this.names.clear();
  }
}
