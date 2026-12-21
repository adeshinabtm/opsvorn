// RFC 6587 framing for syslog over TCP/TLS: octet counting ("<len> <msg>") and non-transparent
// framing (LF, CRLF or NUL trailers), detected per frame so a connection may mix them.
const LF = 10;
const CR = 13;
const NUL = 0;
const SP = 32;
const LT = 60;
const EMPTY = Buffer.alloc(0);

export interface FramerStats {
  frames: number;
  /** Frames longer than the limit (cut to the limit). */
  truncated: number;
}

export class SyslogFramer {
  private buf: Buffer = EMPTY;
  /** NUL-terminated senders (Python's SysLogHandler) may put newlines inside messages. */
  private nulMode = false;
  /** Bytes of an oversized octet-counted frame still to discard. */
  private skip = 0;
  /** Discarding the rest of an oversized non-transparent frame up to its trailer. */
  private discarding = false;
  readonly stats: FramerStats = { frames: 0, truncated: 0 };

  constructor(private readonly maxBytes: number) {}

  /** Bytes buffered while waiting for the rest of a frame. */
  get buffered(): number {
    return this.buf.length;
  }

  /** Feeds a chunk; calls `emit` for every complete frame (payload without framing). */
  push(chunk: Buffer, emit: (frame: Buffer) => void): void {
    const data = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let pos = 0;
    if (!this.nulMode && data.indexOf(NUL) >= 0) this.nulMode = true;
    const out = (frame: Buffer) => {
      this.stats.frames++;
      if (frame.length > this.maxBytes) {
        this.stats.truncated++;
        frame = frame.subarray(0, this.maxBytes);
      }
      if (frame.length) emit(frame);
    };
    while (pos < data.length) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, data.length - pos);
        pos += n;
        this.skip -= n;
        continue;
      }
      if (this.discarding) {
        const end = this.trailer(data, pos);
        if (end < 0) {
          pos = data.length;
          break;
        }
        pos = end + 1;
        this.discarding = false;
        continue;
      }
      const c = data[pos]!;
      if (c === LF || c === CR || c === NUL || c === SP) {
        pos++;
        continue;
      }
      if (c >= 48 && c <= 57) {
        const r = this.octetCounted(data, pos, out);
        if (r === 'wait') break;
        if (r !== 'no') {
          pos = r;
          continue;
        }
      }
      const end = this.trailer(data, pos);
      if (end < 0) {
        if (data.length - pos > this.maxBytes) {
          out(data.subarray(pos, pos + this.maxBytes + 1));
          this.discarding = true;
          pos = data.length;
        }
        break;
      }
      let stop = end;
      if (!this.nulMode && stop > pos && data[stop - 1] === CR) stop--;
      out(data.subarray(pos, stop));
      pos = end + 1;
    }
    // Copy the (small) remainder so the chunk it came from can be freed.
    this.buf = pos >= data.length ? EMPTY : Buffer.from(data.subarray(pos));
  }

  /** The rest of the stream at close: an unterminated last message still counts. */
  end(emit: (frame: Buffer) => void): void {
    if (this.buf.length && !this.discarding && this.skip === 0) {
      const frame = this.buf.length > this.maxBytes ? this.buf.subarray(0, this.maxBytes) : this.buf;
      this.stats.frames++;
      if (this.buf.length > this.maxBytes) this.stats.truncated++;
      emit(frame);
    }
    this.buf = EMPTY;
  }

  private trailer(data: Buffer, from: number): number {
    return data.indexOf(this.nulMode ? NUL : LF, from);
  }

  /** Index after the frame, 'wait' for more data, or 'no' when this is not an octet count. */
  private octetCounted(data: Buffer, pos: number, out: (frame: Buffer) => void): number | 'wait' | 'no' {
    let j = pos;
    while (j < data.length && j - pos < 10 && data[j]! >= 48 && data[j]! <= 57) j++;
    if (j === data.length) return j - pos < 10 ? 'wait' : 'no';
    if (data[j] !== SP || j - pos > 9 || data[pos] === 48) return 'no';
    if (j + 1 >= data.length) return 'wait';
    // A syslog message starts with its PRI; anything else is a plain line that starts with digits.
    if (data[j + 1] !== LT) return 'no';
    const len = Number(data.toString('latin1', pos, j));
    const start = j + 1;
    if (len > this.maxBytes) {
      if (data.length - start < this.maxBytes) return 'wait';
      out(data.subarray(start, start + len > data.length ? data.length : start + len));
      const taken = Math.min(len, data.length - start);
      this.skip = len - taken;
      return start + taken;
    }
    if (data.length - start < len) return 'wait';
    out(data.subarray(start, start + len));
    return start + len;
  }
}

/** Newline-delimited frames (Graphite plaintext): LF or CRLF; overlong lines are cut and the rest skipped. */
export class LineFramer {
  private buf: Buffer = EMPTY;
  private discarding = false;
  readonly stats: FramerStats = { frames: 0, truncated: 0 };

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer, emit: (line: Buffer) => void): void {
    const data = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let pos = 0;
    for (;;) {
      const end = data.indexOf(LF, pos);
      if (end < 0) break;
      if (this.discarding) this.discarding = false;
      else this.out(data.subarray(pos, end > pos && data[end - 1] === CR ? end - 1 : end), emit);
      pos = end + 1;
    }
    if (!this.discarding && data.length - pos > this.maxBytes) {
      this.out(data.subarray(pos, pos + this.maxBytes + 1), emit);
      this.discarding = true;
    }
    this.buf = this.discarding || pos >= data.length ? EMPTY : Buffer.from(data.subarray(pos));
  }

  end(emit: (line: Buffer) => void): void {
    if (this.buf.length && !this.discarding) this.out(this.buf, emit);
    this.buf = EMPTY;
    this.discarding = false;
  }

  private out(line: Buffer, emit: (line: Buffer) => void): void {
    if (!line.length) return;
    this.stats.frames++;
    if (line.length > this.maxBytes) {
      this.stats.truncated++;
      line = line.subarray(0, this.maxBytes);
    }
    emit(line);
  }
}
