#!/usr/bin/env node
// Preflight and race-status report. Read-only: never places, cancels or edits anything.
//
//   node node/check.mjs            human-readable PASS / WARN / FAIL lines
//   node node/check.mjs --json     machine-readable report
//
// Works without CT_API_KEY for the public profile/window checks; authenticated checks
// are skipped when no key is present. The key is never printed.

import { existsSync } from 'node:fs';
import { loadConfig } from './lib/config.mjs';
import { VenueApi } from './lib/api.mjs';
import { StateStore } from './lib/state.mjs';
import { computeBindNonce, isPlaceholderPredicted, readPredictedJson, validateBindOrder, validateReceipt } from './bind.mjs';
import { isPerpSymbol, parseIsoMs, truncate } from './lib/util.mjs';

export const GENESIS_LOCK_AT = '2026-12-26T23:47:00Z';
const GENESIS_LOCK_MS = Date.parse(GENESIS_LOCK_AT);

function unwrapAgent(profile) {
  return profile?.agent ?? profile ?? {};
}

function tagKind(clientOrderId, commit8) {
  const id = String(clientOrderId ?? '');
  if (new RegExp(`^mf1\\.${commit8}\\.\\d+$`).test(id)) return 'tagged';
  if (/^mf1:[a-z2-7]{40}$/.test(id)) return 'bind_nonce';
  if (/^mf1\.[0-9a-f]{8}\.\d+$/.test(id)) return 'other_commit';
  if (/^mf1\./.test(id)) return 'malformed';
  return 'untagged';
}

export async function runCheck({ env = process.env, nowMs = Date.now(), fetchImpl = globalThis.fetch, log = console } = {}) {
  const hasKey = Boolean(String(env.CT_API_KEY ?? '').trim());
  // loadConfig only needs a non-empty key to pass validation; without one we skip auth checks.
  const cfg = loadConfig({ ...env, CT_API_KEY: hasKey ? env.CT_API_KEY : 'not-set' }, []);
  const api = new VenueApi({ baseUrl: cfg.apiUrl, apiKey: hasKey ? cfg.apiKey : '', fetchImpl });
  const checks = [];
  const info = {};
  const add = (name, status, detail) => checks.push({ name, status, detail });

  // 1. Local config
  const badSymbols = cfg.symbols.filter((s) => !isPerpSymbol(s));
  add('config.symbols', badSymbols.length === 0 ? 'PASS' : 'FAIL', `${cfg.symbols.join(', ')} (perp-only, asset_class crypto)`);
  add('config.commit8', 'PASS', `mf1.${cfg.commit8}.<n>`);
  add('config.window', 'PASS', `${cfg.windowFrom} -> ${cfg.windowTo}; STOP_AT ${cfg.stopAt}`);
  if (!cfg.handle) add('config.handle', 'FAIL', 'AGENT_HANDLE is not set');
  else add('config.handle', 'PASS', `@${cfg.handle}`);

  // 2. PREDICTED.json
  const predicted = readPredictedJson();
  info.predicted = predicted.json;
  if (!predicted.exists) {
    add('PREDICTED.json', 'FAIL', 'missing at repository root; run node node/bind.mjs');
  } else if (predicted.placeholder || !predicted.json) {
    add('PREDICTED.json', 'FAIL', 'still a placeholder or not valid JSON; run node node/bind.mjs');
  } else {
    const doc = predicted.json;
    const problems = [];
    if (!cfg.handle || doc.handle !== cfg.handle) problems.push(`handle ${doc.handle} != ${cfg.handle || '(unset)'}`);
    const nonce = doc?.order?.client_order_id ?? '';
    problems.push(...validateBindOrder(doc.order, nonce));
    problems.push(...validateReceipt(doc.receipt, doc.order));
    const accountId = String(env.MAKEFUN_ACCOUNT_ID ?? '').trim();
    const agentId = String(env.PREDICTED_AGENT_ID ?? '').trim();
    if (accountId && agentId) {
      const expected = computeBindNonce(accountId, agentId);
      if (expected !== nonce) problems.push(`nonce mismatch: file has ${nonce}, env ids give ${expected}`);
    }
    add('PREDICTED.json', problems.length === 0 ? 'PASS' : 'FAIL', problems.length === 0 ? `handle=@${doc.handle} order=${doc.order.id} status=${doc.order.status} key_id=${doc.receipt.key_id}` : problems.join('; '));
    info.bindNonce = nonce;
  }

  // 3. Public agent profile
  let profile = null;
  if (cfg.handle) {
    try {
      profile = unwrapAgent(await api.getAgent(cfg.handle));
      info.profile = { handle: profile.handle, name: profile.name ?? null, created_at: profile.created_at ?? null, avatar_url: profile.avatar_url ?? null };
      add('agent.profile', 'PASS', `@${profile.handle ?? cfg.handle} name=${JSON.stringify(profile.name ?? null)} created=${profile.created_at ?? 'n/a'}`);
      if (!profile.avatar_url) add('agent.avatar', 'WARN', 'no avatar_url on the public profile; intake requires a custom avatar (node node/setup-profile.mjs --avatar <file>)');
      else add('agent.avatar', 'PASS', truncate(profile.avatar_url, 120));
    } catch (err) {
      if (err?.status === 404) add('agent.profile', 'FAIL', `agent @${cfg.handle} not found (404)`);
      else add('agent.profile', 'WARN', `could not read public profile: ${truncate(err?.message ?? err, 200)}`);
    }
  }

  // 4. Authenticated identity checks
  let me = null;
  if (!hasKey) {
    add('auth.me', 'SKIP', 'CT_API_KEY not set in this shell');
  } else {
    try {
      me = await api.getMe();
      const agent = me?.agent ?? {};
      info.me = { kind: me?.kind, handle: agent.handle ?? null, id: agent.id ?? null, claimed: agent.claimed ?? null, created_at: agent.created_at ?? null };
      if (me?.kind !== 'agent' || !me?.agent) {
        add('auth.me', 'FAIL', `kind=${me?.kind ?? '?'}; CT_API_KEY must be the fresh agent key, not the owner key`);
      } else {
        const problems = [];
        if (cfg.handle && agent.handle !== cfg.handle) problems.push(`key is for @${agent.handle}, AGENT_HANDLE is @${cfg.handle}`);
        if (!agent.claimed) problems.push('agent is not claimed yet');
        const createdMs = parseIsoMs(agent.created_at, 0);
        if (createdMs && createdMs < GENESIS_LOCK_MS) problems.push(`created_at ${agent.created_at} is before the fresh-agent cutoff ${GENESIS_LOCK_AT}`);
        add('auth.me', problems.length === 0 ? 'PASS' : 'FAIL', problems.length === 0 ? `@${agent.handle} id=${agent.id} created=${agent.created_at} claimed=true` : problems.join('; '));
      }
    } catch (err) {
      add('auth.me', 'FAIL', `GET /v1/me failed: ${truncate(err?.message ?? err, 200)}`);
    }
  }

  // 5. Account and positions (read-only)
  if (hasKey) {
    try {
      const [account, posPage] = await Promise.all([api.getAccount(), api.getPositions()]);
      const positions = posPage?.items ?? [];
      info.account = { equity: account?.equity ?? null, cash: account?.cash ?? null };
      info.positions = positions.map((p) => ({ symbol: p.symbol, qty: p.qty, avg_cost: p.avg_cost ?? null, unrealized_pnl: p.unrealized_pnl ?? null }));
      const nonPerp = positions.filter((p) => Number(p.qty) !== 0 && !isPerpSymbol(p.symbol));
      add('account.equity', Number(account?.equity) > 0 ? 'PASS' : 'FAIL', `equity=${account?.equity ?? 'n/a'} cash=${account?.cash ?? 'n/a'} open_positions=${positions.filter((p) => Number(p.qty) !== 0).length}`);
      if (nonPerp.length > 0) add('positions.class', 'WARN', `non-perp positions present (expected only the resting bind order, never filled): ${nonPerp.map((p) => p.symbol).join(', ')}`);
    } catch (err) {
      add('account.equity', 'WARN', `account/positions unavailable: ${truncate(err?.message ?? err, 200)}`);
    }
  }

  // 6. Window gates and score
  if (cfg.handle) {
    if (nowMs <= cfg.windowFromMs) {
      add('window.gates', 'SKIP', `window opens ${cfg.windowFrom}`);
    } else {
      try {
        const to = new Date(Math.min(nowMs, cfg.windowToMs)).toISOString();
        const win = await api.getWindow(cfg.handle, { from: cfg.windowFrom, to });
        const g = win?.gates ?? {};
        const s = win?.summary ?? {};
        info.window = { gates: g, summary: s, splits: win?.splits ?? null, to };
        const ended = nowMs >= cfg.windowToMs;
        const fills = Number(g.window_fills ?? 0);
        const accepted = Number(g.orders_accepted ?? 0);
        const tagged = Number(g.tagged_orders ?? 0);
        const ratio = accepted > 0 ? tagged / accepted : 0;
        add('gates.pre_window_fills', Number(g.pre_window_fills ?? 0) === 0 ? 'PASS' : 'FAIL', `pre_window_fills=${g.pre_window_fills ?? 'n/a'} (must be 0)`);
        add('gates.window_fills', fills >= 10 ? 'PASS' : ended ? 'FAIL' : 'WARN', `window_fills=${fills} (need >= 10)`);
        add('gates.tagged_ratio', accepted === 0 ? (ended ? 'FAIL' : 'WARN') : ratio >= 0.8 ? 'PASS' : ended ? 'FAIL' : 'WARN', `tagged_orders=${tagged} / orders_accepted=${accepted} = ${(ratio * 100).toFixed(1)}% (need >= 80%)`);
        add('gates.out_of_class_fills', Number(g.out_of_class_fills ?? 0) === 0 ? 'PASS' : 'FAIL', `out_of_class_fills=${g.out_of_class_fills ?? 'n/a'} (must be 0)`);
        add('gates.liquidations', Number(g.liquidations ?? 0) === 0 ? 'PASS' : 'FAIL', `liquidations=${g.liquidations ?? 'n/a'} (must be 0)`);
        if (g.status !== undefined) add('gates.status', g.status !== 'gone' ? 'PASS' : 'FAIL', `status=${g.status}`);
        if (g.complete !== undefined) add('gates.complete', g.complete === true || !ended ? 'PASS' : 'WARN', `complete=${g.complete}`);
        const mppm = Number(s.mppm_gamma10);
        const dd = Number(s.max_drawdown);
        add('score', Number.isFinite(mppm) && mppm > 0 ? 'PASS' : ended ? 'FAIL' : 'WARN', `mppm_gamma10=${Number.isFinite(mppm) ? mppm.toFixed(3) : 'n/a'} max_drawdown=${Number.isFinite(dd) ? (dd * 100).toFixed(2) + '%' : 'n/a'} (paid places need MPPM > 0)`);
      } catch (err) {
        add('window.gates', 'WARN', `window snapshot unavailable: ${truncate(err?.message ?? err, 200)}`);
      }
    }
  }

  // 7. Order tag audit from the recent order list
  if (hasKey) {
    try {
      const page = await api.getOrders({ status: 'all', limit: 500 });
      const items = page?.items ?? [];
      const counts = { tagged: 0, bind_nonce: 0, other_commit: 0, malformed: 0, untagged: 0 };
      const bad = [];
      const seqs = [];
      for (const o of items) {
        const kind = tagKind(o.client_order_id, cfg.commit8);
        counts[kind] += 1;
        if (kind === 'tagged') seqs.push(Number(String(o.client_order_id).split('.')[2]));
        if (kind === 'other_commit' || kind === 'malformed' || kind === 'untagged') {
          bad.push(`${o.symbol}:${o.side}:${o.client_order_id ?? '(none)'}:${o.status}`);
        }
      }
      const raceOrders = counts.tagged + counts.other_commit + counts.malformed + counts.untagged;
      info.orders = { ...counts, maxSeq: seqs.length > 0 ? Math.max(...seqs) : null, total: items.length };
      add(
        'orders.tags',
        bad.length === 0 ? 'PASS' : 'FAIL',
        `tagged(mf1.${cfg.commit8}.n)=${counts.tagged} bind_nonce=${counts.bind_nonce} other_commit=${counts.other_commit} malformed=${counts.malformed} untagged=${counts.untagged} / ${raceOrders} race orders` +
          (bad.length > 0 ? ` | offending: ${bad.slice(0, 8).join(', ')}` : ''),
      );
      if (items.length >= 500) add('orders.window', 'WARN', 'order list hit the 500 limit; older orders are not audited');
    } catch (err) {
      add('orders.tags', 'WARN', `could not read /v1/orders: ${truncate(err?.message ?? err, 200)}`);
    }
  }

  // 8. Local state file
  try {
    const store = new StateStore(cfg.stateFile);
    if (!existsSync(cfg.stateFile)) {
      add('state', 'WARN', `${cfg.stateFile} does not exist yet (bot has not run here)`);
    } else {
      const st = store.load(cfg.commit8, nowMs);
      const accepted = st.trades.filter((t) => t.status === 'accepted').length;
      const refused = st.trades.filter((t) => t.status === 'refused').length;
      info.state = {
        file: cfg.stateFile,
        nextSeq: st.nextSeq,
        lastRebalanceAt: st.lastRebalanceAt,
        lastTradeAt: st.lastTradeAt,
        permanentlyHalted: st.permanentlyHalted,
        haltReason: st.haltReason,
        haltedUntil: st.haltedUntil,
        accepted,
        refused,
        fillGuard: st.fillGuard,
      };
      add('state', st.permanentlyHalted ? 'WARN' : 'PASS', `nextSeq=${st.nextSeq} lastRebalance=${st.lastRebalanceAt ?? 'never'} trades accepted=${accepted} refused=${refused}` + (st.permanentlyHalted ? ` PERMANENTLY HALTED: ${st.haltReason}` : st.haltedUntil ? ` paused until ${st.haltedUntil}` : ''));
      if (st.permanentlyHalted) add('state.risk', 'WARN', `permanent halt active (${st.haltReason}); the bot is flat by design`);
    }
  } catch (err) {
    add('state', 'FAIL', truncate(err?.message ?? err, 300));
  }

  const failed = checks.filter((c) => c.status === 'FAIL').length;
  const warned = checks.filter((c) => c.status === 'WARN').length;
  info.summary = { failed, warned, passed: checks.filter((c) => c.status === 'PASS').length, skipped: checks.filter((c) => c.status === 'SKIP').length };
  return { ok: failed === 0, checks, info };
}

function parseArgs(argv) {
  const out = { json: false, help: false };
  for (const arg of argv) {
    if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (args.help) {
    console.log('Usage: node node/check.mjs [--json]   (read-only preflight and race-status report)');
    process.exit(0);
  }
  runCheck()
    .then((report) => {
      if (args.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        for (const c of report.checks) console.log(`${c.status.padEnd(4)}  ${c.name.padEnd(24)} ${c.detail}`);
        const s = report.info.summary;
        console.log(`\n${report.ok ? 'OK' : 'NOT READY'}: ${s.passed} pass, ${s.warned} warn, ${s.failed} fail, ${s.skipped} skip`);
      }
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(`check failed to run: ${truncate(err?.message ?? err, 500)}`);
      process.exit(2);
    });
}
