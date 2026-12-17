import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hivePaths } from './data-dir.js';
import { RuntimeLifetime } from './lifetime.js';

export const METADATA_SCHEMA = 1;
const OPERATION_CAP = 500;

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export class MetadataUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.code = 'metadata-unavailable';
  }
}

function emptyDoc() {
  return {
    schema: METADATA_SCHEMA,
    cells: {},
    routines: {},
    defaultPickupSpent: {},
    defaultPickupProblems: {},
    launches: {},
    workerLaunches: {},
    workerActivity: {},
    pickupReceipts: {},
    pickupHolds: {},
    pickupAttempts: {},
    pickupRates: {},
    reviews: {},
    operations: {},
    bindings: {},
    beadLayout: {},
    regionLayout: {},
    arrangeAspect: {},
    workstreamColours: {},
    workstreamRefresh: {},
    workstreamShades: {},
    requests: {},
    conversation: {},
    threads: {},
    inbox: {},
    archived: {},
    restoreNotices: {},
    restoring: {},
    prLabels: {},
    ciWaits: {},
    closeouts: {},
    originTopics: {},
    threadDrift: {},
    approvalFollow: {},
    reorganise: {},
  };
}

const sectionBytes = new WeakMap();

function sectionChunk(value) {
  const cacheable = value && typeof value === 'object';
  let bytes = cacheable ? sectionBytes.get(value) : undefined;
  if (bytes === undefined) {
    const text = JSON.stringify(value, null, 2);
    bytes = text === undefined ? null : Buffer.from(text.replace(/\n/g, '\n  '));
    if (cacheable) sectionBytes.set(value, bytes);
  }
  return bytes;
}

function docChunks(doc) {
  const chunks = [];
  for (const [key, value] of Object.entries(doc)) {
    const bytes = sectionChunk(value);
    if (bytes) chunks.push(Buffer.from(`${chunks.length ? ',\n' : '{\n'}  ${JSON.stringify(key)}: `), bytes);
  }
  chunks.push(Buffer.from(chunks.length ? '\n}\n' : '{}\n'));
  return chunks;
}

export function serializeDoc(doc) {
  return Buffer.concat(docChunks(doc)).toString('utf8');
}

function writeChunksAtomic(file, chunks) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      for (const chunk of chunks) {
        for (let at = 0; at < chunk.length;) at += fs.writeSync(fd, chunk, at, chunk.length - at);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function draftOf(base) {
  const draft = {};
  const own = (key, value) => Object.defineProperty(draft, key, { value, writable: true, enumerable: true, configurable: true });
  for (const key of Object.keys(base)) {
    Object.defineProperty(draft, key, {
      enumerable: true,
      configurable: true,
      get() { const value = structuredClone(base[key]); own(key, value); return value; },
      set(value) { own(key, value); },
    });
  }
  return draft;
}

function untouched(draft, key) {
  return typeof Object.getOwnPropertyDescriptor(draft, key)?.get === 'function';
}

function commitDraft(base, draft) {
  const next = {};
  let changed = Object.keys(base).some(key => !Object.hasOwn(draft, key));
  for (const key of Object.keys(draft)) {
    if (untouched(draft, key)) { next[key] = base[key]; continue; }
    const value = draft[key];
    if (Object.hasOwn(base, key) && isDeepStrictEqual(value, base[key])) next[key] = base[key];
    else { next[key] = value; changed = true; }
  }
  return changed ? next : base;
}

function readDoc(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { doc: emptyDoc(), error: null };
    return { doc: emptyDoc(), error: `Hive metadata at ${file} could not be read: ${err.message}` };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { doc: emptyDoc(), error: `Hive metadata at ${file} is not valid JSON (${err.message}). It has been left untouched; repair or move it, then restart.` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { doc: emptyDoc(), error: `Hive metadata at ${file} is not a JSON object. It has been left untouched.` };
  }
  if (raw.schema !== METADATA_SCHEMA) {
    return { doc: emptyDoc(), error: `Hive metadata at ${file} has schema ${JSON.stringify(raw.schema)}; this Hive version reads schema ${METADATA_SCHEMA}. It has been left untouched.` };
  }
  if (raw.requests !== undefined && (!raw.requests || typeof raw.requests !== 'object' || Array.isArray(raw.requests) || Object.entries(raw.requests).some(([id, r]) => !r || r.id !== id || !/^hreq_[0-9a-f]{12}$/.test(id) || !['open', 'answered', 'resolved'].includes(r.state) || typeof r.body !== 'string' || typeof r.cellId !== 'string'))) return { doc: emptyDoc(), error: 'Hive native request metadata is invalid. It has been left untouched; repair it, then restart.' };
  const doc = { ...emptyDoc(), ...raw };
  for (const key of Object.keys(emptyDoc())) {
    if (key !== 'schema' && (!doc[key] || typeof doc[key] !== 'object' || Array.isArray(doc[key]))) doc[key] = {};
  }
  return { doc, error: null };
}

function pruneOperations(doc) {
  const ids = Object.keys(doc.operations);
  if (ids.length <= OPERATION_CAP) return;
  const settled = ids
    .map((id) => doc.operations[id])
    .filter((op) => ['applied', 'error', 'resolved', 'not-applied'].includes(op.state))
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  for (const op of settled.slice(0, ids.length - OPERATION_CAP)) delete doc.operations[op.id];
}

export class MetadataStore {
  #pending = null;

  constructor({ file = hivePaths().metadataFile, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.file = file;
    this.log = log;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.lifetime = new RuntimeLifetime();
    this.version = 0;
    this.writes = 0;
    this.epoch = crypto.randomUUID();
    const { doc, error } = readDoc(file);
    this.doc = doc;
    this.error = error;
    if (error) log(`hive: ${error}`);
  }

  get available() {
    return !this.error;
  }

  get writePending() {
    return !!this.#pending;
  }

  read() {
    return this.doc;
  }

  mutate(fn, { deferWriteMs = 0 } = {}) {
    this.lifetime.assertCurrent();
    if (this.error) throw new MetadataUnavailableError(this.error);
    const draft = draftOf(this.doc);
    const result = fn(draft);
    if (!untouched(draft, 'operations') && draft.operations) pruneOperations(draft);
    const next = commitDraft(this.doc, draft);
    this.lifetime.assertCurrent();
    if (next === this.doc) {
      if (!deferWriteMs && this.#pending) this.flush();
      return result;
    }
    if (deferWriteMs > 0) {
      this.doc = next;
      this.version += 1;
      this.#schedule(deferWriteMs);
      return result;
    }
    this.#write(next);
    this.doc = next;
    this.version += 1;
    return result;
  }

  flush() {
    if (!this.#pending || !this.lifetime.isCurrent()) return false;
    this.#write(this.doc);
    return true;
  }

  #write(doc) {
    writeChunksAtomic(this.file, docChunks(doc));
    this.writes += 1;
    if (this.#pending) {
      this.clearTimer(this.#pending.timer);
      this.#pending = null;
    }
  }

  #schedule(ms) {
    const due = Date.now() + ms;
    if (this.#pending && this.#pending.due <= due) return;
    if (this.#pending) this.clearTimer(this.#pending.timer);
    const timer = this.setTimer(() => {
      if (this.#pending?.timer !== timer) return;
      this.#pending = null;
      if (!this.lifetime.isCurrent()) return;
      try {
        this.#write(this.doc);
      } catch (err) {
        this.log(`hive: could not save Hive metadata: ${err.message}`);
        this.#schedule(ms);
      }
    }, ms);
    timer?.unref?.();
    this.#pending = { due, timer };
  }

  cell(cellId) {
    return this.doc.cells[cellId] || null;
  }

  cellForTask(taskId) {
    return Object.values(this.doc.cells).find((c) => c.taskId === taskId) || null;
  }

  cells() {
    return Object.values(this.doc.cells);
  }
}
