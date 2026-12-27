// Crash-safe local state: the monotonic order counter, risk watermarks and the lock that
// keeps two bot instances from trading the same agent at once.
// The state file lives outside git (.state/ is ignored) and holds no secrets.

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

export function defaultState(commit8, nowMs = Date.now()) {
  return {
    version: 1,
    commit8,
    // A fresh state starts its counter at the current epoch millisecond. Even if the
    // state file were deleted, later restarts pick a larger number and never reuse a tag.
    nextSeq: nowMs,
    lastRebalanceBucket: null,
    lastRebalanceAt: null,
    lastTradeAt: null,
    dayKey: null,
    dayStartEquity: null,
    highWaterEquity: null,
    haltedUntil: null,
    permanentlyHalted: false,
    haltReason: null,
    trades: [],
    fillGuard: { phase: 'idle', qtyText: null, symbol: null, addedAt: null },
    updatedAt: null,
  };
}

function migrate(state, commit8, nowMs) {
  const base = defaultState(commit8, nowMs);
  const out = { ...base, ...state };
  out.fillGuard = { ...base.fillGuard, ...(state.fillGuard ?? {}) };
  out.trades = Array.isArray(state.trades) ? state.trades : [];
  if (!Number.isSafeInteger(out.nextSeq) || out.nextSeq <= 0) out.nextSeq = nowMs;
  return out;
}

export class StateStore {
  constructor(file) {
    this.file = file;
    this.lockFile = `${file}.lock`;
    this.lockHeld = false;
  }

  load(commit8, nowMs = Date.now()) {
    if (!existsSync(this.file)) return defaultState(commit8, nowMs);
    const raw = readFileSync(this.file, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`State file ${this.file} is not valid JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object') throw new Error(`State file ${this.file} is not an object`);
    if (parsed.commit8 !== commit8) {
      throw new Error(
        `State file ${this.file} belongs to commit8=${parsed.commit8}, not ${commit8}. ` +
          'Use the same submitted commit or a new STATE_FILE; never mix tag prefixes.',
      );
    }
    return migrate(parsed, commit8, nowMs);
  }

  save(state) {
    mkdirSync(dirname(this.file), { recursive: true });
    state.updatedAt = new Date().toISOString();
    const tmp = `${this.file}.tmp.${process.pid}`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(state, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }

  acquireLock(nowMs = Date.now()) {
    mkdirSync(dirname(this.file), { recursive: true });
    for (let i = 0; i < 2; i += 1) {
      try {
        const fd = openSync(this.lockFile, 'wx', 0o600);
        try {
          writeSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date(nowMs).toISOString() })}\n`);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        this.lockHeld = true;
        return;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let holder = null;
        try {
          holder = JSON.parse(readFileSync(this.lockFile, 'utf8'));
        } catch {
          holder = null;
        }
        const alive = holder?.pid ? isProcessAlive(holder.pid) : false;
        const ageMs = existsSync(this.lockFile) ? nowMs - statSync(this.lockFile).mtimeMs : 0;
        if (alive && ageMs < 15 * 60_000) {
          throw new Error(`Another bot instance holds ${this.lockFile} (pid ${holder.pid})`);
        }
        // Stale lock from a dead or frozen process: remove once and retry.
        try {
          unlinkSync(this.lockFile);
        } catch {
          // Another process removed it first; retry.
        }
      }
    }
    throw new Error(`Could not acquire ${this.lockFile}`);
  }

  releaseLock() {
    if (!this.lockHeld) return;
    try {
      unlinkSync(this.lockFile);
    } catch {
      // Already gone.
    }
    this.lockHeld = false;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
