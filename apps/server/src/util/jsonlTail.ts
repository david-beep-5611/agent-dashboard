import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const CHUNK_BYTES = 64 * 1024;
// A longer line is dropped.
export const MAX_LINE_BYTES = 16 * 1024 * 1024;

export interface TailCursor {
  offset: number; // byte offset of the first unread byte; starts at 0
  skipping?: boolean; // the bytes before offset belong to a dropped over-long line whose newline has not been seen yet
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
    if (reset) delete cursor.skipping;
    const lines: string[] = [];
    const buffer = Buffer.alloc(CHUNK_BYTES);
    const startOffset = cursor.offset;
    let position = cursor.offset;
    // The bytes of the incomplete line, as copies of the chunks: the newline is searched only in each new chunk.
    let pending: Buffer[] = [];
    let pendingLength = 0;
    let skipping = cursor.skipping === true;
    let bytesRead = 0;
    while (position < size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
      if (!count) break;
      position += count;
      bytesRead += count;
      const chunk = buffer.subarray(0, count);
      let start = 0;
      let end: number;
      while ((end = chunk.indexOf(10, start)) !== -1) {
        // While skipping, the bytes before the newline were already counted in the cursor and pendingLength is 0.
        const length = pendingLength + (end - start);
        if (skipping) {
          skipping = false;
          delete cursor.skipping;
        } else if (length > 0 && length <= MAX_LINE_BYTES) {
          pending.push(chunk.subarray(start, end));
          lines.push(Buffer.concat(pending, length).toString('utf8'));
        }
        pending = [];
        pendingLength = 0;
        cursor.offset += length + 1;
        start = end + 1;
      }
      const rest = count - start;
      if (rest > 0) {
        if (skipping) {
          cursor.offset += rest;
        } else {
          pending.push(Buffer.from(chunk.subarray(start)));
          pendingLength += rest;
          if (pendingLength > MAX_LINE_BYTES) {
            // Too long: drop the bytes read so far and skip up to the newline, which may arrive in a later call.
            cursor.offset += pendingLength;
            cursor.skipping = true;
            skipping = true;
            pending = [];
            pendingLength = 0;
          }
        }
      }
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
