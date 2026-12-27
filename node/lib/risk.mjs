// Portfolio-level and position-level circuit breakers. Pure functions over state + venue data.

import { isFiniteNumber, isPerpSymbol, nextUtcMidnight, parseIsoMs, utcDayKey } from './util.mjs';

/**
 * Decide whether the bot must flatten and/or pause.
 * - Liquidation anywhere on the window -> permanent halt (the score is already at its floor).
 * - Drawdown from the equity high-water mark over MAX_DRAWDOWN_STOP -> permanent halt.
 * - Daily loss over DAILY_LOSS_LIMIT -> flatten, pause until the next UTC midnight.
 * - Single position losing over POSITION_STOP_LOSS_FRAC of equity -> close that position.
 */
export function evaluateRisk({ nowMs, equity, positions, gates, state, cfg }) {
  const actions = [];
  const dayKey = utcDayKey(nowMs);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    const haltedUntilMs = parseIsoMs(state.haltedUntil, 0);
    if (haltedUntilMs && haltedUntilMs <= nowMs) {
      state.haltedUntil = null;
      state.haltReason = null;
    }
  }
  if (!isFiniteNumber(state.dayStartEquity) || state.dayStartEquity <= 0) state.dayStartEquity = equity;
  if (!isFiniteNumber(state.highWaterEquity) || state.highWaterEquity <= 0) state.highWaterEquity = equity;
  if (equity > state.highWaterEquity) state.highWaterEquity = equity;

  const drawdown = state.highWaterEquity > 0 ? Math.max(0, 1 - equity / state.highWaterEquity) : 0;
  let permanentHalt = Boolean(state.permanentlyHalted);
  let haltedUntil = state.haltedUntil;
  let haltReason = state.haltReason;

  if (!permanentHalt) {
    if (gates && Number(gates.liquidations) > 0) {
      permanentHalt = true;
      haltReason = 'liquidation_on_window';
      actions.push({ type: 'close_all', reason: haltReason });
    } else if (drawdown >= cfg.risk.maxDrawdownStop) {
      permanentHalt = true;
      haltReason = `max_drawdown_${(drawdown * 100).toFixed(2)}pct`;
      actions.push({ type: 'close_all', reason: haltReason });
    } else if (
      !haltedUntil &&
      state.dayStartEquity > 0 &&
      equity <= state.dayStartEquity * (1 - cfg.risk.dailyLossLimit)
    ) {
      haltedUntil = new Date(nextUtcMidnight(nowMs)).toISOString();
      haltReason = `daily_loss_limit_${utcDayKey(nowMs)}`;
      actions.push({ type: 'close_all', reason: 'daily_loss_limit' });
    }
  }

  if (actions.length === 0 && !haltedUntil) {
    for (const p of positions) {
      if (!isPerpSymbol(p.symbol)) continue;
      const pnl = Number(p.unrealized_pnl);
      if (isFiniteNumber(pnl) && pnl <= -cfg.risk.positionStopLossFrac * equity) {
        actions.push({ type: 'close', symbol: p.symbol, reason: 'position_stop_loss' });
      }
    }
  }

  return { dayKey, drawdown, actions, permanentHalt, haltedUntil, haltReason };
}
