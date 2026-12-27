// Order construction and execution. Every accepted order carries
// client_order_id = "mf1.<commit8>.<n>" with n persisted and advanced BEFORE the request
// is sent. A retry of the same order reuses the same body (venue idempotency); a new order
// always gets a fresh number. Opening orders are hard-limited to whitelisted perps.

import {
  absQtyText,
  assertPerpSymbol,
  floorToStep,
  isFiniteNumber,
  isPerpSymbol,
  isPositiveNumber,
  nowIso,
  sleep,
  truncate,
} from './util.mjs';

const TRADE_LOG_LIMIT = 400;

export class Executor {
  constructor({ api, cfg, state, store, log = console, dryRun = cfg.dryRun, sleepImpl = sleep, nowFn = () => Date.now() }) {
    this.api = api;
    this.cfg = cfg;
    this.state = state;
    this.store = store;
    this.log = log;
    this.dryRun = dryRun;
    this.sleepImpl = sleepImpl;
    this.nowFn = nowFn;
  }

  nextTag() {
    const seq = this.state.nextSeq;
    if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error(`Invalid order counter: ${seq}`);
    this.state.nextSeq = seq + 1;
    // Persist the advanced counter before the order leaves the process. A crash can only
    // burn a number, never reuse one.
    this.store.save(this.state);
    return { seq, tag: `mf1.${this.cfg.commit8}.${seq}` };
  }

  recordTrade(entry) {
    this.state.trades.push(entry);
    if (this.state.trades.length > TRADE_LOG_LIMIT) {
      this.state.trades = this.state.trades.slice(-TRADE_LOG_LIMIT);
    }
    this.state.lastTradeAt = nowIso(this.nowFn());
    this.store.save(this.state);
  }

  /**
   * Submit one market perp order. Never throws for a venue refusal: it logs and returns
   * { ok: false } so the remaining symbols still get their turn.
   */
  async submitPerpOrder({ symbol, side, qty = null, notional = null, positionEffect = null, reason = '', allowAnyPerp = false }) {
    if (allowAnyPerp) {
      if (!isPerpSymbol(symbol)) throw new Error(`Refusing non-perp symbol: ${symbol}`);
    } else {
      assertPerpSymbol(symbol, this.cfg.symbols);
    }
    if (side !== 'buy' && side !== 'sell') throw new Error(`Invalid side: ${side}`);
    const hasQty = qty !== null && qty !== undefined;
    const hasNotional = notional !== null && notional !== undefined;
    if (hasQty === hasNotional) throw new Error('Exactly one of qty and notional is required');

    let sizeField;
    let sizeValue;
    if (hasQty) {
      const q = String(qty).trim();
      if (!/^\d+(?:\.\d+)?$/.test(q) || !(Number(q) > 0)) throw new Error(`Invalid qty: ${qty}`);
      sizeField = 'qty';
      sizeValue = q;
    } else {
      const n = Number(notional);
      if (!isPositiveNumber(n)) throw new Error(`Invalid notional: ${notional}`);
      sizeField = 'notional';
      sizeValue = n.toFixed(2);
    }

    const { tag } = this.nextTag();
    const body = {
      client_order_id: tag,
      symbol,
      asset_class: 'crypto',
      side,
      type: 'market',
      time_in_force: 'gtc',
      [sizeField]: sizeValue,
    };
    if (positionEffect) body.position_effect = positionEffect;

    const baseLog = { at: nowIso(this.nowFn()), tag, symbol, side, [sizeField]: sizeValue, positionEffect, reason };
    if (this.dryRun) {
      this.log.info(`[DRY] ${side} ${sizeField}=${sizeValue} ${symbol} tag=${tag} effect=${positionEffect ?? '-'} reason=${reason}`);
      this.recordTrade({ ...baseLog, status: 'dry_run' });
      return { ok: true, dryRun: true, tag };
    }

    try {
      const accepted = await this.api.placeOrder(body, { maxAttempts: this.cfg.orderRetries });
      const order = accepted?.order ?? {};
      const receipt = accepted?.receipt ?? {};
      const orderId = receipt?.order_id ?? order?.id ?? '';
      const status = order?.status ?? 'accepted';
      this.log.info(
        `${side} ${sizeField}=${sizeValue} ${symbol} tag=${tag} order=${orderId} status=${status} effect=${positionEffect ?? '-'} reason=${reason}`,
      );
      this.recordTrade({ ...baseLog, status: 'accepted', orderId, venueStatus: status, filledQty: order?.filled_qty ?? null });
      if (this.cfg.orderSpacingMs > 0) await this.sleepImpl(this.cfg.orderSpacingMs);
      return { ok: true, tag, orderId, status, order };
    } catch (err) {
      this.log.error(`${side} ${sizeField}=${sizeValue} ${symbol} tag=${tag} REFUSED: ${truncate(err?.message ?? err, 300)}`);
      this.recordTrade({ ...baseLog, status: 'refused', error: truncate(err?.message ?? String(err), 300) });
      return { ok: false, tag, error: err?.message ?? String(err) };
    }
  }

  getInstrument(symbol, instruments) {
    const live = instruments?.get?.(symbol);
    const base = this.cfg.fallbackInstruments?.[symbol] ?? {};
    const qtyIncrement = live?.qtyIncrement ?? live?.qty_increment ?? base.qtyIncrement;
    const minQty = live?.minQty ?? live?.min_qty ?? base.minQty;
    if (!qtyIncrement || !minQty) throw new Error(`No quantity increment known for ${symbol}`);
    return {
      qtyIncrement: String(qtyIncrement),
      minQty: String(minQty),
      tradable: live?.tradable !== false,
      status: live?.status ?? 'unknown',
    };
  }

  async closePosition(pos, reason) {
    const qtyNumber = Number(pos.qty);
    if (!isFiniteNumber(qtyNumber) || qtyNumber === 0) return { ok: true, skipped: true };
    const qtyText = absQtyText(pos.qty);
    const side = qtyNumber > 0 ? 'sell' : 'buy';
    return this.submitPerpOrder({
      symbol: pos.symbol,
      side,
      qty: qtyText,
      positionEffect: 'close',
      reason,
      allowAnyPerp: true,
    });
  }

  async closeAll(positions, reason) {
    const results = [];
    for (const pos of positions) {
      if (!isPerpSymbol(pos.symbol)) continue;
      if (!(Number(pos.qty) !== 0)) continue;
      results.push(await this.closePosition(pos, reason));
    }
    return results;
  }

  async openOrAdd({ symbol, side, notional, equity, price, instruments, reason }) {
    const inst = this.getInstrument(symbol, instruments);
    if (!inst.tradable) {
      this.log.warn(`${symbol} is not tradable right now; skipping ${reason}`);
      return { ok: false, skipped: true };
    }
    if (!isPositiveNumber(price)) return { ok: false, skipped: true };
    const hardCap = equity * this.cfg.strategy.maxOrderEquityFrac;
    const cappedNotional = Math.min(notional, hardCap);
    if (!(cappedNotional > 0)) return { ok: false, skipped: true };
    const qtyInfo = floorToStep(cappedNotional / price, inst.qtyIncrement);
    if (qtyInfo.units <= 0 || qtyInfo.value < Number(inst.minQty)) {
      this.log.info(`${symbol} ${reason}: notional ${cappedNotional.toFixed(2)} below min_qty after rounding; skipped`);
      return { ok: false, skipped: true };
    }
    return this.submitPerpOrder({ symbol, side, qty: qtyInfo.text, positionEffect: 'open', reason });
  }

  /**
   * Move every configured perp toward its target weight with a no-trade band.
   * Position flips are done in two steps: close now, open on a later cycle once flat.
   */
  async rebalance({ equity, positions, targets, prices, instruments }) {
    if (!isPositiveNumber(equity)) throw new Error(`Invalid equity: ${equity}`);
    const s = this.cfg.strategy;
    const perpPositions = positions.filter((p) => isPerpSymbol(p.symbol) && Number(p.qty) !== 0);
    const bySymbol = new Map(perpPositions.map((p) => [p.symbol, p]));
    const actions = [];

    for (const symbol of this.cfg.symbols) {
      const pos = bySymbol.get(symbol) ?? null;
      const curQty = pos ? Number(pos.qty) : 0;
      let price = prices.get(symbol);
      if (!isPositiveNumber(price) && pos) price = Number(pos.mark_price ?? pos.avg_cost);
      const targetW = Number(targets.get(symbol) ?? 0);
      if (!isFiniteNumber(price) || price <= 0) {
        this.log.warn(`${symbol}: no price available, skipping rebalance`);
        continue;
      }
      const curW = (curQty * price) / equity;
      const targetQty = (targetW * equity) / price;

      if (curQty !== 0 && (targetW === 0 || Math.sign(targetQty) !== Math.sign(curQty))) {
        const res = await this.closePosition(pos, targetW === 0 ? 'rebalance_exit' : 'rebalance_flip_close');
        actions.push({ symbol, action: 'close', targetW, curW, ...res });
        continue;
      }
      if (targetW === 0) continue;

      if (curQty === 0) {
        const res = await this.openOrAdd({
          symbol,
          side: targetW > 0 ? 'buy' : 'sell',
          notional: Math.abs(targetW) * equity,
          equity,
          price,
          instruments,
          reason: 'rebalance_open',
        });
        actions.push({ symbol, action: 'open', targetW, curW, ...res });
        continue;
      }

      const diffW = targetW - curW;
      if (Math.abs(diffW) < s.band) continue;

      if (Math.abs(targetW) > Math.abs(curW)) {
        const deltaNotional = (Math.abs(targetW) - Math.abs(curW)) * equity;
        if (deltaNotional < equity * s.minTradeEquityFrac) continue;
        const res = await this.openOrAdd({
          symbol,
          side: targetW > 0 ? 'buy' : 'sell',
          notional: deltaNotional,
          equity,
          price,
          instruments,
          reason: 'rebalance_add',
        });
        actions.push({ symbol, action: 'add', targetW, curW, ...res });
      } else {
        const inst = this.getInstrument(symbol, instruments);
        const absCur = Math.abs(curQty);
        const absTarget = Math.abs(targetQty);
        const reduceQty = absCur - absTarget;
        if (!(reduceQty > 0)) continue;
        let qtyText;
        let whole = false;
        if (absTarget < Number(inst.minQty) || absTarget * price < 1) {
          qtyText = absQtyText(pos.qty);
          whole = true;
        } else {
          const qtyInfo = floorToStep(reduceQty, inst.qtyIncrement);
          if (qtyInfo.units <= 0) continue;
          if (absCur - qtyInfo.value < Number(inst.minQty)) {
            qtyText = absQtyText(pos.qty);
            whole = true;
          } else {
            qtyText = qtyInfo.text;
          }
        }
        if (Number(qtyText) >= absCur) whole = true;
        const res = await this.submitPerpOrder({
          symbol,
          side: curQty > 0 ? 'sell' : 'buy',
          qty: qtyText,
          positionEffect: 'close',
          reason: whole ? 'rebalance_reduce_all' : 'rebalance_reduce',
        });
        actions.push({ symbol, action: whole ? 'close' : 'reduce', targetW, curW, ...res });
      }
    }

    // A perp position in a symbol we no longer configure (never a spot coin) is closed.
    for (const pos of perpPositions) {
      if (this.cfg.symbols.includes(pos.symbol)) continue;
      const res = await this.closePosition(pos, 'unconfigured_perp_exit');
      actions.push({ symbol: pos.symbol, action: 'close_unconfigured', ...res });
    }
    return actions;
  }
}
