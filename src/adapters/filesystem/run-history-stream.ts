import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { runSegmentName } from '../../application/run-history-types.js';

/** Pending text kept back for line-wise redaction before it is forced out. */
const MAX_PENDING_REDACTION_CHARS = 64 * 1024;

export class StreamWriter {
  bytes = 0;
  retained = 0;
  readonly omitted: Array<{ from: number; to: number }> = [];
  private readonly segments: Array<{ start: number; size: number }> = [];
  private fd: number | null = null;
  private pending = '';
  private readonly decoder = new StringDecoder('utf8');

  private readonly directory: () => string;
  private readonly segmentBytes: number;
  private readonly maxBytes: number;
  private readonly redactor: ((_: string) => string) | null;
  private readonly onSegment: () => void;

  constructor(directory: () => string, segmentBytes: number, maxBytes: number, redactor: ((_: string) => string) | null, onSegment: () => void) {
    this.directory = directory;
    this.segmentBytes = segmentBytes;
    this.maxBytes = maxBytes;
    this.redactor = redactor;
    this.onSegment = onSegment;
  }

  write(chunk: Buffer): void {
    if (!this.redactor) { this.append(chunk); return; }
    // Redact whole lines so a credential split across two chunks is still seen.
    this.pending += this.decoder.write(chunk);
    const cut = this.pending.lastIndexOf('\n');
    if (cut >= 0) {
      this.append(Buffer.from(this.redactor(this.pending.slice(0, cut + 1)), 'utf8'));
      this.pending = this.pending.slice(cut + 1);
    }
    if (this.pending.length > MAX_PENDING_REDACTION_CHARS) { this.flushPending(); }
  }

  close(): void {
    try {
      if (this.redactor) {
        this.pending += this.decoder.end();
        this.flushPending();
      }
    } finally { this.discard(); }
  }

  discard(): void {
    const fd = this.fd;
    this.fd = null;
    this.pending = '';
    if (fd !== null) { fs.closeSync(fd); }
  }

  private flushPending(): void {
    if (this.pending && this.redactor) { this.append(Buffer.from(this.redactor(this.pending), 'utf8')); }
    this.pending = '';
  }

  private append(data: Buffer): void {
    let cursor = 0;
    while (cursor < data.length) {
      let current = this.segments[this.segments.length - 1];
      if (!current || current.size >= this.segmentBytes || this.fd === null) {
        if (this.fd !== null) {
          const fd = this.fd;
          this.fd = null;
          fs.closeSync(fd);
        }
        const directory = this.directory();
        fs.mkdirSync(directory, { recursive: true });
        current = { start: this.bytes, size: 0 };
        this.segments.push(current);
        this.fd = fs.openSync(path.join(directory, runSegmentName(current.start)), 'a');
        this.enforceCap();
        this.onSegment();
      }
      const take = Math.min(data.length - cursor, this.segmentBytes - current.size);
      const written = fs.writeSync(this.fd, data, cursor, take);
      if (written === 0) { throw new Error('Run history segment write made no progress'); }
      cursor += written;
      current.size += written;
      this.bytes += written;
      this.retained += written;
    }
  }

  /** Keep the first segment (how the run began) and the newest ones; drop the middle. */
  private enforceCap(): void {
    while (this.retained + this.segmentBytes > this.maxBytes && this.segments.length > 2) {
      const [dropped] = this.segments.splice(1, 1);
      try { fs.rmSync(path.join(this.directory(), runSegmentName(dropped.start)), { force: true }); } catch { /* reported as omitted either way */ }
      this.retained -= dropped.size;
      const last = this.omitted[this.omitted.length - 1];
      if (last && last.to === dropped.start) { last.to = dropped.start + dropped.size; }
      else { this.omitted.push({ from: dropped.start, to: dropped.start + dropped.size }); }
    }
  }
}
