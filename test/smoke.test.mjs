// Dependency-free tests: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBindNonce, base32Lower, buildBindBody, validateBindOrder, validateReceipt } from '../node/bind.mjs';
import { defaultState } from '../node/lib/state.mjs';
import { Executor } from '../node/lib/execution.mjs';
import { evaluateRisk } from '../node/lib/risk.mjs';
import { countWindowPerpFills } from '../node/lib/fillguard.mjs';
import { parseClosedBars } from '../node/lib/market.mjs';
import { computeSignal, emaLast } from '../node/lib/strategy.mjs';
import { loadConfig } from '../node/lib/config.mjs';

const silent = { info() {}, warn() {}, error() {} };

function fakeSetup({ apiImpl } = {}) {
  const calls = [];
  const store = { saves: 0, save() { this.saves += 1; } };
  const state = defaultState('abcdef12', 1_000_000);
  const api = {
    placeOrder: async (body, opts) => {
      calls.push({ body, atNextSeq: state.nextSeq, savesBeforeCall: store.saves });
      if (apiImpl) return apiImpl(body, opts, calls.length);
      return { order: { id: `ord_${calls.length}`, status: 'accepted', filled_qty: '0' }, receipt: { order_id: `ord_${calls.length}` } };
    },
  };
  const cfg = {
    dryRun: false, commit8: 'abcdef12', orderRetries: 1, orderSpacingMs: 0,
    symbols: ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID'],
    strategy: { maxOrderEquityFrac: 0.2, band: 0.03, minTradeEquityFrac: 0.005 },
    fallbackInstruments: {
      'BTC-PERP.HYPERLIQUID': { qtyIncrement: '0.00001', minQty: '0.00001' },
      'ETH-PERP.HYPERLIQUID': { qtyIncrement: '0.0001', minQty: '0.0001' },
    },
  };
  const executor = new Executor({ api, cfg, state, store, log: silent, dryRun: false, sleepImpl: async () => {}, nowFn: () => 1_000_000 });
  return { executor, api, calls, state, store, cfg };
}

const instruments = new Map([
  ['BTC-PERP.HYPERLIQUID', { qtyIncrement: '0.00001', minQty: '0.00001', tradable: true }],
  ['ETH-PERP.HYPERLIQUID', { qtyIncrement: '0.0001', minQty: '0.0001', tradable: true }],
]);

const riskCfg = { risk: { dailyLossLimit: 0.02, maxDrawdownStop: 0.07, positionStopLossFrac: 0.02 } };
const DAY = Date.UTC(2026, 11, 28, 12, 0, 0);

test('bind nonce is deterministic, 40 base32 chars, and account/agent specific', () => {
  const a = computeBindNonce('acct-1', 'agt_aaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.match(a, /^mf1:[a-z2-7]{40}$/);
  assert.equal(a, computeBindNonce('acct-1', 'agt_aaaaaaaaaaaaaaaaaaaaaaaaaa'));
  assert.notEqual(a, computeBindNonce('acct-2', 'agt_aaaaaaaaaaaaaaaaaaaaaaaaaa'));
  assert.notEqual(a, computeBindNonce('acct-1', 'agt_bbbbbbbbbbbbbbbbbbbbbbbbbb'));
  assert.equal(base32Lower(Buffer.from('f')), 'my');
  assert.equal(base32Lower(Buffer.from('foobar')), 'mzxw6ytboi');
});

test('bind body and validation describe the resting BTC-USD $1 limit buy', () => {
  const nonce = computeBindNonce('acct-1', 'agt_aaaaaaaaaaaaaaaaaaaaaaaaaa');
  const body = buildBindBody(nonce);
  assert.deepEqual(validateBindOrder({ ...body, id: 'ord_1', status: 'accepted', filled_qty: '0' }, nonce), []);
  assert.ok(validateBindOrder({ ...body, limit_price: '2', filled_qty: '0' }, nonce).some((p) => p.includes('limit_price')));
  assert.ok(validateBindOrder({ ...body, symbol: 'BTC-PERP.HYPERLIQUID', filled_qty: '0' }, nonce).length > 0);
  assert.ok(validateReceipt({ signature: '<PLACEHOLDER_SIGNATURE>' }, { client_order_id: nonce }).length > 0);
});

test('order tags advance a persisted counter before the request and never repeat', async () => {
  const { executor, calls, state, store } = fakeSetup({
    apiImpl: (body, opts, n) => {
      if (n === 2) throw new Error('venue said no');
      return { order: { id: `ord_${n}`, status: 'accepted', filled_qty: '0' }, receipt: {} };
    },
  });
  const start = state.nextSeq;
  const r1 = await executor.submitPerpOrder({ symbol: 'BTC-PERP.HYPERLIQUID', side: 'buy', notional: 1000, positionEffect: 'open', reason: 't' });
  assert.equal(r1.ok, true);
  assert.equal(r1.tag, `mf1.abcdef12.${start}`);
  assert.equal(calls[0].atNextSeq, start + 1, 'counter must be advanced and saved before the POST');
  assert.equal(calls[0].savesBeforeCall >= 1, true);
  const r2 = await executor.submitPerpOrder({ symbol: 'BTC-PERP.HYPERLIQUID', side: 'buy', notional: 1000, positionEffect: 'open', reason: 't' });
  assert.equal(r2.ok, false);
  const r3 = await executor.submitPerpOrder({ symbol: 'BTC-PERP.HYPERLIQUID', side: 'sell', notional: 500, positionEffect: 'close', reason: 't' });
  assert.equal(r3.tag, `mf1.abcdef12.${start + 2}`);
  assert.equal(new Set(calls.map((c) => c.body.client_order_id)).size, 3);
  assert.equal(calls[0].body.asset_class, 'crypto');
  assert.equal(calls[0].body.symbol, 'BTC-PERP.HYPERLIQUID');
  assert.equal(store.saves >= 3, true);
});

test('spot symbols and unconfigured perps are refused before any request is sent', async () => {
  const { executor, calls } = fakeSetup();
  await assert.rejects(() => executor.submitPerpOrder({ symbol: 'BTC-USD', side: 'buy', notional: 5, reason: 'spot' }), /Refusing/);
  await assert.rejects(() => executor.submitPerpOrder({ symbol: 'DOGE-PERP.HYPERLIQUID', side: 'buy', notional: 5, reason: 'x' }), /Refusing/);
  assert.equal(calls.length, 0);
  await assert.rejects(() => executor.submitPerpOrder({ symbol: 'BTC-USD', side: 'buy', notional: 5, reason: 'close', allowAnyPerp: true }), /Refusing/);
  assert.equal(calls.length, 0);
});

test('rebalance: opens to target, respects the no-trade band, flips via close first', async () => {
  const { executor, calls } = fakeSetup();
  const prices = new Map([['BTC-PERP.HYPERLIQUID', 50_000], ['ETH-PERP.HYPERLIQUID', 3_000]]);
  const base = { equity: 100_000, prices, instruments, targets: new Map([['BTC-PERP.HYPERLIQUID', 0.2], ['ETH-PERP.HYPERLIQUID', 0]]) };

  const a1 = await executor.rebalance({ ...base, positions: [] });
  assert.equal(a1.length, 1);
  assert.equal(calls[0].body.side, 'buy');
  assert.equal(calls[0].body.qty, '0.40000'); // 20k / 50k, floored to 0.00001
  assert.equal(calls[0].body.position_effect, 'open');

  const held = [{ symbol: 'BTC-PERP.HYPERLIQUID', qty: '0.40000', mark_price: '50000' }];
  const a2 = await executor.rebalance({ ...base, positions: held, targets: new Map([['BTC-PERP.HYPERLIQUID', 0.205], ['ETH-PERP.HYPERLIQUID', 0]]) });
  assert.equal(a2.length, 0, 'a 0.5pp drift is inside the 3pp band');
  assert.equal(calls.length, 1);

  const a3 = await executor.rebalance({ ...base, positions: held, targets: new Map([['BTC-PERP.HYPERLIQUID', -0.2], ['ETH-PERP.HYPERLIQUID', 0]]) });
  assert.equal(a3.length, 1);
  assert.equal(calls[1].body.side, 'sell');
  assert.equal(calls[1].body.qty, '0.40000');
  assert.equal(calls[1].body.position_effect, 'close', 'flip closes the old position first; the new side opens on a later cycle');
});

test('risk: daily loss pauses until next UTC midnight, drawdown and liquidations halt permanently, position stop closes', () => {
  let state = defaultState('abcdef12', 1);
  state.dayKey = '2026-12-28';
  state.dayStartEquity = 100_000;
  state.highWaterEquity = 100_000;
  let r = evaluateRisk({ nowMs: DAY, equity: 97_000, positions: [], gates: null, state, cfg: riskCfg });
  assert.equal(r.actions[0].type, 'close_all');
  assert.equal(r.haltedUntil, '2026-12-29T00:00:00.000Z');
  state.dayStartEquity = 100_000;

  const nextDay = Date.UTC(2026, 11, 29, 0, 0, 1);
  r = evaluateRisk({ nowMs: nextDay, equity: 99_500, positions: [], gates: null, state, cfg: riskCfg });
  assert.equal(r.haltedUntil, null, 'pause lifts at the next UTC day');
  assert.equal(r.actions.length, 0);

  state = defaultState('abcdef12', 1);
  state.highWaterEquity = 100_000;
  state.dayStartEquity = 100_000;
  r = evaluateRisk({ nowMs: DAY, equity: 92_000, positions: [], gates: { liquidations: 0 }, state, cfg: riskCfg });
  assert.equal(r.permanentHalt, true);
  assert.equal(r.actions[0].type, 'close_all');

  state = defaultState('abcdef12', 1);
  r = evaluateRisk({ nowMs: DAY, equity: 100_000, positions: [], gates: { liquidations: 1 }, state, cfg: riskCfg });
  assert.equal(r.permanentHalt, true);

  state = defaultState('abcdef12', 1);
  r = evaluateRisk({
    nowMs: DAY, equity: 100_000, gates: { liquidations: 0 }, state, cfg: riskCfg,
    positions: [{ symbol: 'ETH-PERP.HYPERLIQUID', qty: '1', unrealized_pnl: '-2500' }, { symbol: 'BTC-PERP.HYPERLIQUID', qty: '0.1', unrealized_pnl: '-10' }],
  });
  assert.deepEqual(r.actions.map((a) => a.symbol), ['ETH-PERP.HYPERLIQUID']);
  assert.equal(r.permanentHalt, false);
});

test('fill guard input counts only in-window crypto perp fills', () => {
  const cfg = { windowFromMs: Date.parse('2026-12-26T23:48:00Z') };
  const fills = [
    { asset_class: 'crypto', symbol: 'BTC-PERP.HYPERLIQUID', filled_at: '2026-12-26T23:48:00Z' },
    { asset_class: 'crypto', symbol: 'BTC-PERP.HYPERLIQUID', filled_at: '2026-12-26T23:47:59Z' },
    { asset_class: 'crypto', symbol: 'BTC-USD', filled_at: '2026-12-27T01:00:00Z' },
    { asset_class: 'stock', symbol: 'AAPL-PERP.HYPERLIQUID', filled_at: '2026-12-27T01:00:00Z' },
    { asset_class: 'crypto', symbol: 'SOL-PERP.HYPERLIQUID', filled_at: '2026-12-28T01:00:00Z' },
  ];
  assert.equal(countWindowPerpFills(fills, cfg), 2);
});

test('market parsing keeps only closed candles, sorted and deduplicated', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const bars = parseClosedBars([
    { t: now - 7_200_000, T: now - 1, o: 1, h: 2, l: 1, c: 2, v: 1 },
    { t: now - 3_600_000, T: now + 1, o: 1, h: 2, l: 1, c: 3, v: 1 },
    { t: now - 7_200_000, T: now - 1, o: 1, h: 2, l: 1, c: 2.5, v: 1 },
    { t: 'x', T: 1, o: 1, h: 1, l: 1, c: 1 },
  ], now);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].c, 2.5);
});

test('strategy: warmup, trend direction, trend-EMA veto and funding filter', () => {
  const cfg = loadConfig({ RACE_COMMIT8: 'abcdef12', DRY_RUN: '1' }, []);
  const s = cfg.strategy;
  const make = (closes) => closes.map((c, i) => ({ t: i * 14_400_000, T: i * 14_400_000 + 1, o: c, h: c, l: c, c, v: 1 }));
  const up = Array.from({ length: 90 }, (_, i) => 100 * 1.004 ** i);
  const down = Array.from({ length: 90 }, (_, i) => 100 * 0.996 ** i);
  const flat = Array.from({ length: 90 }, (_, i) => 100 + (i % 2 ? 0.05 : -0.05));

  assert.equal(computeSignal(make(up.slice(0, 20)), {}, s).ready, false);
  const longSig = computeSignal(make(up), { fundingRate: 0.00001 }, s);
  assert.equal(longSig.signal, 1);
  const shortSig = computeSignal(make(down), { fundingRate: -0.00001 }, s);
  assert.equal(shortSig.signal, -1);
  assert.equal(computeSignal(make(flat), {}, s).signal, 0);
  // 0.00005/hour = 43.8% annualized: above the 30% block, below the 60% exit.
  assert.equal(computeSignal(make(up), { fundingRate: 0.00005 }, s).reason, 'funding_pays_long');
  assert.equal(computeSignal(make(down), { fundingRate: 0.00005 }, s).signal, -1, 'a short that receives funding is not blocked');
  assert.equal(computeSignal(make(down), { fundingRate: -0.00005 }, s).reason, 'funding_pays_short');
  assert.equal(computeSignal(make(up), { fundingRate: 0.0001 }, s).reason, 'funding_extreme'); // 87.6% annualized: exit
  assert.equal(computeSignal(make(up), { fundingRate: 0.001 }, s).reason, 'funding_extreme'); // 876% annualized: exit
  assert.equal(computeSignal(make(down), { fundingRate: 0.001 }, s).reason, 'funding_extreme');
  assert.ok(Math.abs(emaLast([1, 2, 3, 4], 3) - (2 * (2 / 4) + 3 * (2 / 4) + 4 * 0 + 1 * 0)) < 5);
});
