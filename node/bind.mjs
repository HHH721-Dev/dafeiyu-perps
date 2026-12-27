#!/usr/bin/env node
// One-shot bind for predicted-perps-week-01.
//
// Places the single resting far-below-touch BTC-USD limit buy ($1, qty 0.0001, GTC)
// carrying the deterministic nonce
//   mf1: + first 40 lowercase base32 chars of
//   sha256("makefun predicted bind v1\n<predicted-perps-week-01>\n<account>\n<agent>")
// and writes the order + signed receipt to PREDICTED.json at the repository root.
// That order never fills, so out_of_class_fills stays 0.
//
// Run:
//   CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
//   PREDICTED_AGENT_HANDLE=<handle> node node/bind.mjs
//
// The kit's own starter/node/bind.mjs does the same thing with the same env vars and
// the same nonce. If you ran the kit binder, this script detects the existing bind
// order and writes the same PREDICTED.json. --dry-run prints the body without network.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PERPS_COMPETITION } from './lib/config.mjs';
import { truncate } from './lib/util.mjs';

export const BIND_SUBJECT = 'makefun predicted bind v1';
export const PREDICTED_ROOT = fileURLToPath(new URL('..', import.meta.url));

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic bind nonce; must match the kit binder byte for byte. */
export function computeBindNonce(accountId, agentId, competition = PERPS_COMPETITION) {
  const preimage = `${BIND_SUBJECT}\n${competition}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

export function buildBindBody(nonce) {
  return {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
    extended_hours: false,
  };
}

function sameNumber(value, expected) {
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n - expected) < 1e-12;
}

/** Returns a list of problems with the bind order; empty means it is the right resting order. */
export function validateBindOrder(order, nonce) {
  const problems = [];
  if (!order || typeof order !== 'object') return ['bind order is missing'];
  if (order.client_order_id !== nonce) problems.push(`client_order_id is ${order.client_order_id ?? 'missing'}, expected ${nonce}`);
  if (order.symbol !== 'BTC-USD') problems.push(`symbol is ${order.symbol}, expected BTC-USD`);
  if (order.asset_class !== 'crypto') problems.push(`asset_class is ${order.asset_class}, expected crypto`);
  if (order.side !== 'buy') problems.push(`side is ${order.side}, expected buy`);
  if (order.type !== 'limit') problems.push(`type is ${order.type}, expected limit`);
  if (String(order.qty ?? '') !== '0.0001' && !sameNumber(order.qty, 0.0001)) problems.push(`qty is ${order.qty}, expected 0.0001`);
  if (!sameNumber(order.limit_price, 1)) problems.push(`limit_price is ${order.limit_price}, expected 1`);
  if (String(order.time_in_force ?? '').toLowerCase() !== 'gtc') problems.push(`time_in_force is ${order.time_in_force}, expected gtc`);
  if (Number(order.filled_qty ?? 0) !== 0) problems.push(`filled_qty is ${order.filled_qty}; the bind order must never fill`);
  if (order.status === 'rejected' || order.status === 'canceled' || order.status === 'expired') {
    problems.push(`order status is ${order.status}`);
  }
  return problems;
}

export function validateReceipt(receipt, order) {
  const problems = [];
  if (!receipt || typeof receipt !== 'object') return ['receipt is missing'];
  for (const field of ['key_id', 'agent_id', 'order_id', 'client_order_id', 'body_hash', 'commitment', 'signature', 'server_time']) {
    if (typeof receipt[field] !== 'string' || receipt[field].trim() === '') problems.push(`receipt.${field} is missing`);
  }
  const sig = String(receipt.signature ?? '');
  if (/placeholder|^<|^\.\.\./i.test(sig)) problems.push('receipt.signature is a placeholder');
  if (receipt.client_order_id && order?.client_order_id && receipt.client_order_id !== order.client_order_id) {
    problems.push('receipt.client_order_id does not match the order');
  }
  if (receipt.order_id && order?.id && receipt.order_id !== order.id) problems.push('receipt.order_id does not match the order');
  return problems;
}

export function isPlaceholderPredicted(text) {
  return /<[^>\n]+>|PLACEHOLDER/i.test(text);
}

export function readPredictedJson(root = PREDICTED_ROOT) {
  const file = join(root, 'PREDICTED.json');
  if (!existsSync(file)) return { exists: false, file, raw: '', json: null, placeholder: true };
  const raw = readFileSync(file, 'utf8');
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  return { exists: true, file, raw, json, placeholder: isPlaceholderPredicted(raw) };
}

function readBindEnv(env) {
  const pick = (...names) => {
    for (const name of names) {
      const v = env[name];
      if (typeof v === 'string' && v.trim() !== '') return v.trim();
    }
    return '';
  };
  return {
    apiKey: pick('CT_API_KEY'),
    accountId: pick('MAKEFUN_ACCOUNT_ID'),
    agentId: pick('PREDICTED_AGENT_ID', 'PREDICTED_AGENT_ID_FOR_BIND'),
    handle: pick('PREDICTED_AGENT_HANDLE', 'AGENT_HANDLE', 'PREDICTED_AGENT'),
    apiUrl: pick('PREDICTED_API_URL', 'CT_API_URL') || 'https://api.predicted.gg',
  };
}

/** Find an already-placed bind order (for example placed by the kit binder) and its receipt. */
async function findExistingBind(api, nonce) {
  const page = await api.getOrders({ status: 'all', limit: 50, clientOrderId: nonce });
  const items = page?.items ?? [];
  const order = items.find((o) => o?.client_order_id === nonce) ?? null;
  if (!order) return null;
  const receipt = page?.receipt ?? order?.receipt ?? null;
  return { order, receipt };
}

async function writePredicted(root, handle, order, receipt) {
  const doc = { handle, order, receipt };
  const file = join(root, 'PREDICTED.json');
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return file;
}

export async function bind({ env = process.env, root = PREDICTED_ROOT, dryRun = false, force = false, log = console } = {}) {
  const e = readBindEnv(env);
  const missing = [];
  if (!e.accountId) missing.push('MAKEFUN_ACCOUNT_ID');
  if (!e.agentId) missing.push('PREDICTED_AGENT_ID');
  if (!e.handle) missing.push('PREDICTED_AGENT_HANDLE');
  if (!dryRun && !e.apiKey) missing.push('CT_API_KEY');
  if (missing.length > 0) throw new Error(`Missing environment variable(s): ${missing.join(', ')}`);
  if (!/^agt_[a-z2-7]{26}$/.test(e.agentId)) throw new Error(`PREDICTED_AGENT_ID must look like agt_<26 lowercase base32 chars>, got: ${truncate(e.agentId, 40)}`);

  const nonce = computeBindNonce(e.accountId, e.agentId);
  const body = buildBindBody(nonce);
  log.log(`bind nonce: ${nonce}`);
  log.log(`bind order: ${body.side} ${body.qty} ${body.symbol} @ limit ${body.limit_price} ${body.time_in_force} (never fills)`);

  if (dryRun) {
    log.log('dry run: no request sent, PREDICTED.json not written');
    return { dryRun: true, nonce, body };
  }

  const existing = readPredictedJson(root);
  if (existing.exists && !existing.placeholder && !force) {
    const prev = existing.json ?? {};
    const prevNonce = prev?.order?.client_order_id ?? '';
    if (prevNonce === nonce && prev.handle === e.handle) {
      const problems = [
        ...validateBindOrder(prev.order, nonce),
        ...validateReceipt(prev.receipt, prev.order),
      ];
      if (problems.length === 0) {
        log.log(`PREDICTED.json already holds this bind (order ${prev.order.id}); nothing to do`);
        return { nonce, body, alreadyBound: true, file: existing.file, order: prev.order };
      }
    }
    if (!force) {
      throw new Error(
        'PREDICTED.json already exists with different content. Refusing to overwrite it. ' +
          'Use --force only if you intend to replace it for this same fresh agent.',
      );
    }
  }

  const { VenueApi } = await import('./lib/api.mjs');
  const api = new VenueApi({ baseUrl: e.apiUrl, apiKey: e.apiKey });

  let order = null;
  let receipt = null;
  const prior = await findExistingBind(api, nonce);
  if (prior?.order) {
    order = prior.order;
    receipt = prior.receipt;
    log.log(`found existing bind order ${order.id} (status ${order.status}); reusing it`);
  }

  if (!order || !receipt) {
    // POST is idempotent on client_order_id: a retry or re-run returns the same order + receipt.
    const res = await api.placeOrder(body, { maxAttempts: 3 });
    order = res?.order ?? order;
    receipt = res?.receipt ?? receipt;
    if (!receipt) {
      const again = await findExistingBind(api, nonce);
      order = order ?? again?.order ?? null;
      receipt = receipt ?? again?.receipt ?? null;
    }
  }

  const orderProblems = validateBindOrder(order, nonce);
  if (orderProblems.length > 0) throw new Error(`Bind order failed validation: ${orderProblems.join('; ')}`);
  const receiptProblems = validateReceipt(receipt, order);
  if (receiptProblems.length > 0) {
    throw new Error(
      `Signed receipt unavailable from this endpoint (${receiptProblems.join('; ')}). ` +
        'Run the kit binder starter/node/bind.mjs with the same env vars and commit its PREDICTED.json unchanged.',
    );
  }

  // Keep only the documented top-level shape; the receipt is stored verbatim.
  const file = await writePredicted(root, e.handle, order, receipt);
  log.log(`wrote ${file}: handle=@${e.handle} order=${order.id} status=${order.status} receipt.key_id=${receipt.key_id}`);
  return { nonce, body, file, order, receipt };
}

function parseArgs(argv) {
  const out = { dryRun: false, force: false };
  for (const arg of argv) {
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (args.help) {
    console.log('Usage: node node/bind.mjs [--dry-run] [--force]');
    console.log('Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE');
    process.exit(0);
  }
  bind({ dryRun: args.dryRun, force: args.force }).catch((err) => {
    console.error(`bind failed: ${truncate(err?.message ?? err, 600)}`);
    process.exit(1);
  });
}
