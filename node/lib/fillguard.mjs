// Last-days participation guard: the race requires at least 10 perp fills.
// When the window is closing and fills are short, make tiny risk-neutral round trips on the
// first configured perp (an add followed, after the fill settles, by a matching reduce).
// This is deliberately small (0.4% of equity) so MPPM is essentially unaffected.

import { absQtyText, ceilToStep, floorToStep, isPerpSymbol, isPositiveNumber, nowIso } from './util.mjs';

export function countWindowPerpFills(fills, cfg) {
  if (!Array.isArray(fills)) return 0;
  let count = 0;
  for (const fill of fills) {
    if (!fill || fill.asset_class !== 'crypto' || !isPerpSymbol(fill.symbol)) continue;
    const at = Date.parse(fill.filled_at);
    if (Number.isFinite(at) && at >= cfg.windowFromMs) count += 1;
  }
  return count;
}

export async function runFillGuard({ executor, state, positions, prices, equity, fills, instruments, cfg, nowMs, log = console }) {
  const guardCfg = cfg.fillGuard;
  if (!guardCfg.enabled) return { acted: false, reason: 'disabled' };
  if (nowMs >= cfg.stopAtMs) return { acted: false, reason: 'past_stop' };
  const opensAt = cfg.windowToMs - guardCfg.windowHours * 3_600_000;
  if (nowMs < opensAt) return { acted: false, reason: 'too_early' };

  const windowFills = countWindowPerpFills(fills, cfg);
  if (windowFills >= guardCfg.targetFills) return { acted: false, reason: 'enough_fills', windowFills };

  const symbol = cfg.symbols[0];
  const price = prices.get(symbol);
  if (!isPositiveNumber(price)) return { acted: false, reason: 'no_price', windowFills };
  if (!cfg.symbols.includes(symbol)) return { acted: false, reason: 'no_symbol', windowFills };

  const inst = executor.getInstrument(symbol, instruments);
  if (!inst.tradable) return { acted: false, reason: 'not_tradable', windowFills };
  const minQty = Number(inst.minQty);
  const targetNotional = Math.max(guardCfg.tinyNotionalFrac * equity, minQty * price * 2);
  const tiny = ceilToStep(targetNotional / price, inst.qtyIncrement);
  if (!(tiny.units > 0)) return { acted: false, reason: 'tiny_zero', windowFills };

  const pos = positions.find((p) => p.symbol === symbol && Number(p.qty) !== 0) ?? null;
  const curQty = pos ? Number(pos.qty) : 0;
  const guard = state.fillGuard ?? (state.fillGuard = { phase: 'idle', qtyText: null, symbol: null, addedAt: null });

  if (guard.phase === 'opened') {
    if (!pos) {
      guard.phase = 'idle';
      guard.qtyText = null;
      executor.store.save(state);
      return { acted: false, reason: 'position_gone', windowFills };
    }
    const absCur = Math.abs(curQty);
    const planned = Number(guard.qtyText ?? tiny.text);
    let qtyText;
    if (!(planned > 0) || absCur <= planned || absCur - planned < minQty) {
      qtyText = absQtyText(pos.qty); // close exactly what is held
    } else {
      const qtyInfo = floorToStep(planned, inst.qtyIncrement);
      qtyText = qtyInfo.text;
    }
    const res = await executor.submitPerpOrder({
      symbol,
      side: curQty > 0 ? 'sell' : 'buy',
      qty: qtyText,
      positionEffect: 'close',
      reason: 'fill_guard_reduce',
    });
    if (res.ok) {
      guard.phase = 'idle';
      guard.qtyText = null;
      guard.addedAt = null;
      executor.store.save(state);
      log.info(`fill guard: reduced ${symbol} (window fills before action: ${windowFills})`);
      return { acted: true, windowFills };
    }
    return { acted: false, reason: 'reduce_refused', windowFills };
  }

  // Phase idle: add a tiny amount on the current side, or open a tiny long when flat.
  const side = curQty < 0 ? 'sell' : 'buy';
  const res = await executor.submitPerpOrder({
    symbol,
    side,
    qty: tiny.text,
    positionEffect: 'open',
    reason: 'fill_guard_add',
  });
  if (res.ok) {
    guard.phase = 'opened';
    guard.symbol = symbol;
    guard.qtyText = tiny.text;
    guard.addedAt = nowIso(nowMs);
    executor.store.save(state);
    log.info(`fill guard: added ${tiny.text} ${symbol} (${side}); will reduce next cycle (window fills before action: ${windowFills})`);
    return { acted: true, windowFills };
  }
  return { acted: false, reason: 'add_refused', windowFills };
}
