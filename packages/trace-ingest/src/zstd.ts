import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import * as zlib from "node:zlib";

export const ZSTD_MAGIC = 0xfd2fb528;
const MAX_DECODED_BYTES = 128 * 1024 * 1024;

function frameEnd(input: Buffer, start: number): { end: number; skippable: boolean } {
  let cursor = start;
  function take(size: number): number {
    const offset = cursor;
    cursor += size;
    if (cursor > input.length) throw new Error("Incomplete zstd frame");
    return offset;
  }

  const magic = input.readUInt32LE(take(4));
  if ((magic >>> 4) === 0x0184d2a5) {
    take(input.readUInt32LE(take(4)));
    return { end: cursor, skippable: true };
  }
  if (magic !== ZSTD_MAGIC) throw new Error("Invalid zstd frame");
  const descriptor = input[take(1)];
  if (descriptor & 0x08) throw new Error("Unsupported zstd frame descriptor");
  const singleSegment = Boolean(descriptor & 0x20);
  if (!singleSegment) take(1);
  take([0, 1, 2, 4][descriptor & 3]);
  take([singleSegment ? 1 : 0, 2, 4, 8][descriptor >>> 6]);
  let block: number;
  do {
    block = input.readUIntLE(take(3), 3);
    const type = (block >>> 1) & 3;
    if (type === 3) throw new Error("Invalid zstd block");
    take(type === 1 ? 1 : block >>> 3);
  } while (!(block & 1));
  if (descriptor & 4) take(4);
  return { end: cursor, skippable: false };
}

export function decodeZstdFrames(input: Buffer, maxBytes = MAX_DECODED_BYTES): Buffer {
  const decompress = zlib.zstdDecompressSync;
  if (!decompress) throw new Error("Native zstd is unavailable");
  const frames: Buffer[] = [];
  let remaining = maxBytes;
  for (let start = 0; start < input.length;) {
    const { end, skippable } = frameEnd(input, start);
    if (!skippable) {
      const frame = decompress(input.subarray(start, end), { maxOutputLength: Math.max(1, remaining) });
      remaining -= frame.length;
      if (remaining < 0) throw new Error("Decoded session exceeds size limit");
      frames.push(frame);
    }
    start = end;
  }
  return Buffer.concat(frames);
}

export async function readSessionText(logPath: string, maxBytes = MAX_DECODED_BYTES): Promise<string> {
  const file = await open(logPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let input: Buffer;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error("Session log is not a supported file");
    // Read only the initial snapshot size while DSH may be appending.
    const snapshot = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < snapshot.length) {
      const { bytesRead } = await file.read(snapshot, offset, snapshot.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    input = snapshot.subarray(0, offset);
  } finally {
    await file.close();
  }
  if (!/\.(zstd|zst)$/i.test(logPath)) return input.toString("utf8");
  try {
    return decodeZstdFrames(input, maxBytes).toString("utf8");
  } catch {
    // Use stdin so a changing log cannot mix bytes from two snapshots.
    try {
      return execFileSync("zstd", ["-dc"], {
        input, maxBuffer: maxBytes, timeout: 10_000, stdio: ["pipe", "pipe", "pipe"]
      }).toString("utf8");
    } catch {
      throw new Error("Unable to decode zstd session log");
    }
  }
}
