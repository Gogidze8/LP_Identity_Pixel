// Bounded live writer. JSONL is written before push(); failures remain replayable.
// Only fully completed records receive status 111, so live/replay writers cannot
// replace success with partial flags.
import { rawRow, organizedRow, payloadRow } from './transform.mjs';

export class ChSink {
  constructor({ url, user, password, onError, fetchImpl = fetch,
    maxRecords = 2000, maxBytes = 32 * 1024 * 1024, batchSize = 500,
    flushMs = 1000, timeoutMs = 15000, closeTimeoutMs = 25000 }) {
    this.url = (url || '').replace(/\/+$/, '');
    this.user = user || 'default';
    this.password = password || '';
    this.onError = onError || (() => {});
    this.fetch = fetchImpl;
    Object.assign(this, { maxRecords, maxBytes, batchSize, flushMs, timeoutMs, closeTimeoutMs });
    this.queue = [];
    this.pendingBytes = 0;
    this.pendingRecords = 0;
    this.timer = null;
    this.flushPromise = null;
    this.activeAbort = null;
    this.closed = false;
    this.closeExpired = false;
    this.loggedDown = false;
    this.loggedFull = false;
    this.deferredRecords = 0;
  }

  push(record) {
    if (this.closed) return false;
    if (this.pendingRecords >= this.maxRecords) return this.defer();
    const entry = { requestId: record.request_id, raw: [], organized: [], payload: [], valid: true };
    try { entry.raw = [JSON.stringify(rawRow(record))]; }
    catch (error) { this.onError('raw transform deferred to JSONL replay: ' + error.message); return false; }
    for (const [field, transform] of [['organized', organizedRow], ['payload', payloadRow]]) {
      try {
        const result = transform(record);
        entry[field] = (Array.isArray(result) ? result : result ? [result] : []).map(row => JSON.stringify(row));
      } catch (error) {
        entry.valid = false;
        this.onError(field + ' transform deferred to JSONL replay: ' + error.message);
      }
    }
    entry.bytes = [...entry.raw, ...entry.organized, ...entry.payload]
      .reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
    if (this.pendingBytes + entry.bytes > this.maxBytes) return this.defer();
    this.pendingBytes += entry.bytes;
    this.pendingRecords += 1;
    this.queue.push(entry);
    if (this.queue.length >= this.batchSize) void this.flush();
    else this.schedule();
    return true;
  }

  defer() {
    this.deferredRecords += 1;
    if (!this.loggedFull) {
      this.loggedFull = true;
      this.onError('clickhouse live queue full; records retained in JSONL for replay');
    }
    return false;
  }

  schedule() {
    if (this.timer || this.flushPromise || this.closed || !this.queue.length) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.flushMs);
    this.timer.unref?.();
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.flushPromise) return this.flushPromise;
    this.flushPromise = this.drain().finally(() => {
      this.flushPromise = null;
      this.schedule();
    });
    return this.flushPromise;
  }

  async drain() {
    while (this.queue.length && !this.closeExpired) {
      const batch = this.queue.splice(0, this.batchSize);
      let complete = true;
      try {
        for (const [field, table] of [['raw', 'raw_requests'], ['organized', 'organized'], ['payload', 'payloads']]) {
          try { await this.insert('pixel_identity.' + table, batch.flatMap(entry => entry[field])); }
          catch (error) { complete = false; this.reportFailure(error); }
          if (this.closeExpired) { complete = false; break; }
        }
        if (complete) {
          const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
          const ver = Date.now();
          const rows = batch.filter(entry => entry.valid).map(entry => JSON.stringify({
            request_id: entry.requestId, raw_done: 1, organized_done: 1, payload_done: 1,
            updated_at: now, ver,
          }));
          try { await this.insert('pixel_identity.ingest_status', rows); this.loggedDown = false; }
          catch (error) { this.reportFailure(error); }
        }
      } finally {
        this.pendingBytes -= batch.reduce((total, entry) => total + entry.bytes, 0);
        this.pendingRecords -= batch.length;
        if (this.pendingBytes < this.maxBytes / 2 && this.pendingRecords < this.maxRecords / 2) this.loggedFull = false;
      }
      // Arrivals during an insert belong to the next coalescing window. Without
      // this yield, continuous traffic turns drain() into tiny back-to-back
      // inserts, creating new parts and merge work for every few requests.
      // Full batches and shutdown still drain immediately within the same bounds.
      if (!this.closed && this.queue.length < this.batchSize) break;
    }
  }

  reportFailure(error) {
    if (!this.loggedDown) {
      this.loggedDown = true;
      this.onError('clickhouse live insert deferred to JSONL replay: ' + error.message);
    }
  }

  async insert(table, lines) {
    if (!lines.length) return;
    if (this.closeExpired) throw new Error('shutdown drain deadline reached');
    const controller = new AbortController();
    this.activeAbort = controller;
    const timer = setTimeout(() => controller.abort(new Error(table + ': ClickHouse insert deadline exceeded')), this.timeoutMs);
    try {
      const target = new URL(this.url + '/');
      target.searchParams.set('query', 'INSERT INTO ' + table + ' FORMAT JSONEachRow');
      target.searchParams.set('async_insert', '0');
      target.searchParams.set('wait_end_of_query', '1');
      const response = await this.fetch(target, {
        method: 'POST', body: lines.join('\n'), signal: controller.signal,
        headers: { 'X-ClickHouse-User': this.user, 'X-ClickHouse-Key': this.password },
      });
      // Read to EOF: receiving headers is not a completed insert.
      let bytes = 0;
      if (response.body) {
        for await (const chunk of response.body) {
          bytes += chunk.length;
          if (bytes > 65536) { controller.abort(); throw new Error(table + ': oversized insert response'); }
        }
      }
      if (!response.ok) throw new Error(table + ': HTTP ' + response.status);
      // ClickHouse may report a late exception in a 200 response body. INSERT
      // succeeds with an empty body; anything else must remain replayable.
      if (bytes) throw new Error(table + ': unexpected nonempty insert response');
    } finally {
      clearTimeout(timer);
      if (this.activeAbort === controller) this.activeAbort = null;
    }
  }

  async close() {
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const deadline = setTimeout(() => {
      this.closeExpired = true;
      this.activeAbort?.abort(new Error('ClickHouse shutdown deadline exceeded'));
    }, this.closeTimeoutMs);
    try {
      await this.flush();
    } finally {
      clearTimeout(deadline);
      if (this.queue.length) this.onError('clickhouse shutdown deferred ' + this.queue.length + ' records to JSONL replay');
      this.queue = [];
      this.pendingBytes = 0;
      this.pendingRecords = 0;
    }
  }
}
