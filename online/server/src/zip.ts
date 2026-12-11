// A zip archive written as a stream ("Download all my scenes", ./account.ts):
// each entry is compressed (deflate) as a whole and written with its local
// header, the central directory at the end. No ZIP64: an archive stops with
// ZipTooLarge before it passes 4 GB or 65,535 entries (an account's export is
// far below: 2,000 scenes, 1 GB of images). Names are UTF-8 (flag bit 11).

import { promisify } from "node:util";
import { deflateRaw as deflateRawCb } from "node:zlib";

const deflateRaw = promisify(deflateRawCb);

export class ZipTooLarge extends Error {}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 as zip uses it */
export const crc32 = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

/** a date as MS-DOS time and date (local fields in UTC; zip can't say the zone) */
export const dosTime = (at: Date) => {
  const year = Math.min(Math.max(at.getUTCFullYear(), 1980), 2107);
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
};

const MAX_U32 = 0xffffffff;
const MAX_ENTRIES = 0xffff;
const UTF8_NAMES = 0x0800;
const DEFLATE = 8;
const VERSION = 20;

type Entry = { name: Uint8Array; crc: number; compressed: number; size: number; offset: number; time: number; date: number };

export class ZipWriter {
  private readonly entries: Entry[] = [];
  private offset = 0;

  /** write: gets the archive's bytes in order (await it: backpressure) */
  constructor(private readonly write: (chunk: Uint8Array) => Promise<void>) {}

  private async out(chunk: Uint8Array) {
    if (this.offset + chunk.length > MAX_U32) {
      throw new ZipTooLarge("The archive would be larger than 4 GB");
    }
    this.offset += chunk.length;
    await this.write(chunk);
  }

  /** one file (its whole content) */
  async add(name: string, data: Uint8Array, at: Date = new Date()) {
    if (this.entries.length >= MAX_ENTRIES) {
      throw new ZipTooLarge("Too many files for one archive");
    }
    const nameBytes = new TextEncoder().encode(name);
    const compressed = new Uint8Array(await deflateRaw(data));
    const { time, date } = dosTime(at);
    const entry: Entry = { name: nameBytes, crc: crc32(data), compressed: compressed.length, size: data.length, offset: this.offset, time, date };
    if (entry.size > MAX_U32 || entry.compressed > MAX_U32) {
      throw new ZipTooLarge(`${name} is larger than 4 GB`);
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(VERSION, 4);
    header.writeUInt16LE(UTF8_NAMES, 6);
    header.writeUInt16LE(DEFLATE, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.compressed, 18);
    header.writeUInt32LE(entry.size, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);
    await this.out(header);
    await this.out(nameBytes);
    await this.out(compressed);
    this.entries.push(entry);
  }

  /** the central directory and its end record: the archive is complete */
  async finish() {
    const start = this.offset;
    for (const entry of this.entries) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(VERSION, 4);
      header.writeUInt16LE(VERSION, 6);
      header.writeUInt16LE(UTF8_NAMES, 8);
      header.writeUInt16LE(DEFLATE, 10);
      header.writeUInt16LE(entry.time, 12);
      header.writeUInt16LE(entry.date, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.compressed, 20);
      header.writeUInt32LE(entry.size, 24);
      header.writeUInt16LE(entry.name.length, 28);
      // extra, comment, disk, internal and external attributes: 0
      header.writeUInt32LE(entry.offset, 42);
      await this.out(header); // NOSONAR S9382: the archive's bytes in order
      await this.out(entry.name); // NOSONAR S9382: the archive's bytes in order
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(this.offset - start, 12);
    end.writeUInt32LE(start, 16);
    await this.out(end);
  }
}

const FORBIDDEN = /[/\\:*?"<>|\u0000-\u001f\u007f]/g; // NOSONAR S6324: control characters are exactly what is removed

/** without spaces and dots at either end (Windows drops trailing ones; a leading dot hides the file) */
const trimmed = (name: string) => {
  const edge = (char: string) => char === "." || char.trim() === "";
  let start = 0;
  let end = name.length;
  while (start < end && edge(name[start])) {
    start++;
  }
  while (end > start && edge(name[end - 1])) {
    end--;
  }
  return name.slice(start, end);
};

/** names Windows keeps for devices, with any extension ("CON", "nul.txt", "COM1"): a file can't have them */
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** at most `max` UTF-16 units, never half of a surrogate pair (an emoji cut in two is no valid name) */
export const cutAt = (text: string, max: number) => {
  if (text.length <= max) {
    return text;
  }
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end);
};

/** a scene's name as a file name: safe characters, cut, no device name */
const safeName = (name: string) => {
  const base = trimmed(cutAt(trimmed(name.replace(FORBIDDEN, "_")), 150)) || "scene";
  return RESERVED.test(base) ? `_${base}` : base;
};

/**
 * File names inside the archive: a scene's name made safe for every file
 * system (no slashes, colons, control characters, no device names like CON;
 * at most 150 characters, never half an emoji), unique per folder
 * regardless of case ("Plan", "plan (2)").
 */
export class ZipNames {
  private readonly used = new Set<string>();

  take(folder: string, name: string, extension: string) {
    const base = safeName(name);
    for (let n = 1; ; n++) {
      const numbered = n === 1 ? base : `${base} (${n})`;
      const candidate = `${folder}/${numbered}${extension}`;
      if (!this.used.has(candidate.toLowerCase())) {
        this.used.add(candidate.toLowerCase());
        return candidate;
      }
    }
  }
}
