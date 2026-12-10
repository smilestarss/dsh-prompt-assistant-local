/**
 * Diagnostics sink for the prompt assistant.
 *
 * Every stage of the prediction pipeline records one line here so a failure can
 * be located without a debugger attached: context extraction, model routing,
 * adapter preparation, streaming, parsing and the client's own render events.
 * Lines carry no conversation text — only lengths, hashes, statuses, codes and
 * truncated error messages.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BYTES = 2 * 1024 * 1024;
const RING = 400;

const ring = [];
let dir = null;
let file = null;
let warned = false;
let consoleEcho = process.env.DSH_PA_DEBUG === '1';

function paths() {
  if (file !== null) return { dir, file };
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  dir = path.join(home, 'state', 'dsh-prompt-assistant-local');
  file = path.join(dir, 'diag.jsonl');
  return { dir, file };
}

function clean(value, depth = 0) {
  if (value === null || value === undefined) return undefined;
  const type = typeof value;
  if (type === 'string') return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  if (type === 'number' || type === 'boolean') return value;
  if (type === 'bigint') return String(value);
  if (type === 'function' || type === 'symbol') return undefined;
  if (depth > 2) return '[deep]';
  if (Array.isArray(value)) return value.slice(0, 12).map((item) => clean(item, depth + 1));
  if (value instanceof Error) {
    return { name: value.name, code: value.code, message: String(value.message).slice(0, 300) };
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const cooked = clean(item, depth + 1);
    if (cooked !== undefined) out[key] = cooked;
  }
  return out;
}

/**
 * Append one diagnostic entry.
 * @param {string} stage - stable stage name such as `context:failed`.
 * @param {Record<string, unknown>} [data] - scalar detail; conversation text is never passed here.
 * @returns {Record<string, unknown>} the stored entry.
 */
export function record(stage, data = {}) {
  const entry = { t: new Date().toISOString(), stage, ...clean(data) };
  ring.push(entry);
  if (ring.length > RING) ring.shift();
  if (consoleEcho) {
    try { console.log('[dsh-pa]', stage, JSON.stringify(entry)); } catch { /* ignore */ }
  }
  try {
    const target = paths();
    fs.mkdirSync(target.dir, { recursive: true });
    try {
      if (fs.statSync(target.file).size > MAX_BYTES) fs.renameSync(target.file, `${target.file}.1`);
    } catch { /* first write */ }
    fs.appendFileSync(target.file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (error) {
    if (!warned) {
      warned = true;
      try { console.warn('[dsh-pa] diagnostics unavailable:', error?.message); } catch { /* ignore */ }
    }
  }
  return entry;
}

/** Recent entries kept in memory, newest last. */
export function recent(limit = 80) {
  const count = Math.max(1, Math.min(RING, Number(limit) || 80));
  return ring.slice(-count);
}

/** Absolute path of the JSONL file, for the user to inspect. */
export function location() {
  return paths().file;
}

/** Enable or disable stderr echo. */
export function setEcho(enabled) {
  consoleEcho = enabled === true;
}
