import { appendFile, open, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SEGMENT = /^requests-\d{8}T\d{9}Z-\d+-\d+\.jsonl$/;
const BLOCK = 1024 * 1024;

async function syncDirectory(dir) {
  const handle = await open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function readBlock(handle, offset, length) {
  const data = Buffer.allocUnsafe(length);
  let pos = 0;
  while (pos < length) {
    const { bytesRead } = await handle.read(data, pos, length - pos, offset + pos);
    if (!bytesRead) throw new Error('Unexpected capture journal EOF');
    pos += bytesRead;
  }
  return data;
}

// Only a newline terminates a record. A failed append can leave a torn tail.
async function completeBytes(file, size) {
  const source = await open(file, 'r');
  try {
    for (let end = size; end > 0;) {
      const start = Math.max(0, end - BLOCK);
      const last = (await readBlock(source, start, end - start)).lastIndexOf(10);
      if (last >= 0) return start + last + 1;
      end = start;
    }
    return 0;
  } finally { await source.close(); }
}

// One exclusive writer per private journal directory. JsonlWriter serializes
// input, bounds the request queue and rotates after any failed append.
export class CaptureJournal {
  constructor({ dir, logDir, statusFile, limit = 1024 ** 3, write = appendFile,
    report = event => console.error(JSON.stringify(event)) }) {
    this.dir = dir;
    this.logDir = logDir;
    this.statusFile = statusFile;
    this.limit = limit;
    this.write = write;
    this.report = report;
    this.segments = [];
    this.used = 0;
    this.failed = false;
  }

  async initialize() {
    if ((await stat(this.dir)).dev === (await stat(this.logDir)).dev) {
      throw new Error('Capture journal requires a separate filesystem');
    }
    for (const name of (await readdir(this.dir)).sort()) {
      if (!SEGMENT.test(name)) throw new Error('Unexpected capture journal entry');
      const file = path.join(this.dir, name);
      const size = (await stat(file)).size;
      const bytes = await completeBytes(file, size);
      this.report({ event: 'capture_recover', bytes, incomplete_bytes: size - bytes });
      this.segments.push({ file, size, bytes, sealed: true });
      this.used += size;
    }
    // Validate any existing prefix before opening the listener. Never replace
    // or truncate a file that replay may already have checkpointed.
    await this.drain();
    this.timer = setInterval(() => this.tick(), 250);
    this.timer.unref();
    if (this.statusFile) {
      await this.observe();
      this.heartbeat = setInterval(() => {
        if (this.observing) return;
        this.observing = this.observe().catch(error => {
          this.report({ event: 'capture_status_error', code: error.code });
        }).finally(() => { this.observing = null; });
      }, 5000);
      this.heartbeat.unref();
    }
  }

  async append(file, line) {
    this.writing = Date.now();
    try {
      await this.store(file, line);
      if (line) this.writeFailed = false;
    } catch (error) {
      this.writeFailed = true;
      throw error;
    } finally { this.writing = 0; }
  }

  async store(file, line) {
    const bytes = Buffer.byteLength(line);
    if (this.used + bytes > this.limit || (!bytes && this.segments.length >= 32)) {
      throw Object.assign(new Error('Capture journal full'), { code: 'LISTENER_BUSY' });
    }
    if (!bytes) {
      if (this.current) this.current.sealed = true;
      await this.write(file, '', { flag: 'wx', mode: 0o600 });
      await syncDirectory(this.dir);
      this.current = { file, bytes: 0, size: 0, sealed: false };
      this.segments.push(this.current);
      return;
    }
    const segment = this.current;
    if (segment.file !== file || segment.sealed) throw new Error('Invalid capture segment');
    this.used += bytes;
    segment.size += bytes;
    try {
      await this.write(file, line, { mode: 0o600, flush: true });
      segment.bytes += bytes;
    } catch (error) {
      segment.sealed = true;
      throw error;
    }
  }

  async copy(segment, end) {
    const target = path.join(this.logDir, path.basename(segment.file));
    const source = await open(segment.file, 'r');
    try {
      const dest = await open(target, 'a+', 0o600);
      try {
        let offset = (await dest.stat()).size;
        if (offset > end || (segment.offset != null && offset !== segment.offset)) {
          throw new Error('Unexpected capture mirror length');
        }
        // On restart or a partial copy, compare bytes, including any fragment
        // of a UTF-8 character, before resuming at the exact byte offset.
        if (segment.offset == null) {
          for (let pos = 0; pos < offset; pos += BLOCK) {
            const length = Math.min(BLOCK, offset - pos);
            if (!(await readBlock(source, pos, length)).equals(await readBlock(dest, pos, length))) {
              throw new Error('Capture mirror prefix mismatch');
            }
          }
        }
        while (offset < end) {
          const block = await readBlock(source, offset, Math.min(BLOCK, end - offset));
          await dest.appendFile(block);
          offset += block.length;
        }
        if (segment.sealed && end === segment.bytes) await dest.sync();
        segment.offset = end;
      } finally { await dest.close(); }
    } finally { await source.close(); }
  }

  async drain() {
    while (this.segments.length) {
      const segment = this.segments[0];
      const end = segment.bytes;
      const sealed = segment.sealed;
      if (!sealed && (segment.offset ?? 0) === end) return;
      try {
        await this.copy(segment, end);
      } catch (error) {
        segment.offset = undefined;
        throw error;
      }
      if (!sealed) continue;
      await syncDirectory(this.logDir);
      await unlink(segment.file);
      this.segments.shift();
      this.used -= segment.size;
      await syncDirectory(this.dir);
      this.report({ event: 'capture_mirrored', bytes: end, retained_bytes: this.used });
    }
  }

  tick() {
    const first = this.segments[0];
    if (this.running || !first || (!first.sealed && first.bytes === (first.offset ?? 0))) return;
    if (this.failed && Date.now() - this.started < 5000) return;
    this.started = Date.now();
    this.running = this.drain().then(() => {
      const elapsed_ms = Date.now() - this.started;
      if (this.failed || elapsed_ms > 30000) this.report({ event: 'capture_mirror_caught_up', elapsed_ms });
      this.failed = false;
    }, error => {
      if (!this.failed) this.report({ event: 'capture_mirror_error', code: error.code ?? error.message });
      this.failed = true;
    }).finally(() => { this.running = null; });
  }

  async observe() {
    const at = Date.now();
    const mirror_ms = this.running ? at - this.started : 0;
    const write_ms = this.writing ? at - this.writing : 0;
    const pending_bytes = this.segments.reduce((sum, s) => sum + s.bytes - (s.offset ?? 0), 0);
    const healthy = !this.failed && !this.writeFailed && mirror_ms < 60000 && write_ms < 5000
      && this.used < this.limit * 0.8;
    const status = { at, healthy, pending_bytes, retained_bytes: this.used, mirror_ms, write_ms };
    if (healthy !== this.healthy) this.report({ event: 'capture_journal_health', ...status });
    this.healthy = healthy;
    await writeFile(this.statusFile + '.tmp', JSON.stringify(status), { mode: 0o600 });
    await rename(this.statusFile + '.tmp', this.statusFile);
  }

  async close() {
    clearInterval(this.timer);
    clearInterval(this.heartbeat);
    await this.observing;
    if (this.current) this.current.sealed = true;
    await this.running;
    await this.drain();
  }
}
