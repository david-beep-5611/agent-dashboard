import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const CHUNK_BYTES = 64 * 1024;

export interface TailCursor {
  offset: number; // byte offset of the first unread byte; starts at 0
}

export interface TailResult {
  lines: string[]; // complete lines without the trailing "\n", utf8, empty lines dropped
  reachedEnd: boolean; // every byte up to the file size seen at the start of the call has been read
  reset: boolean; // the file was smaller than the cursor: the cursor was set to 0 and the file read from the start
  mtimeMs: number;
}

// Reads the lines appended since `cursor.offset`. The cursor advances only past complete lines, so an
// incomplete last line is read again on the next call. `maxBytes` is a soft limit checked after each chunk.
export function readNewLines(cursor: TailCursor, path: string, maxBytes: number): TailResult | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const stat = fstatSync(fd);
    const size = stat.size;
    let reset = false;
    if (size < cursor.offset) {
      cursor.offset = 0;
      reset = true;
    }
    const lines: string[] = [];
    const buffer = Buffer.alloc(CHUNK_BYTES);
    const startOffset = cursor.offset;
    let position = cursor.offset;
    let pending = Buffer.alloc(0);
    let bytesRead = 0;
    while (position < size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
      if (!count) break;
      position += count;
      bytesRead += count;
      pending = pending.length === 0 ? Buffer.from(buffer.subarray(0, count)) : Buffer.concat([pending, buffer.subarray(0, count)]);
      let start = 0;
      let end: number;
      while ((end = pending.indexOf(10, start)) !== -1) {
        if (end > start) lines.push(pending.subarray(start, end).toString('utf8'));
        cursor.offset += end - start + 1;
        start = end + 1;
      }
      pending = pending.subarray(start);
      // Soft limit: stop only after a line was consumed, so a line longer than maxBytes is read to its end.
      if (bytesRead >= maxBytes && cursor.offset > startOffset) break;
    }
    return { lines, reachedEnd: position >= size, reset, mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
