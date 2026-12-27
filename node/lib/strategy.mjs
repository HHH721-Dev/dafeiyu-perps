// Volatility-targeted trend following on closed 4h candles, with a BTC volatility
// regime filter and a funding-cost filter. Pure functions: no I/O, easy to test.

import { isFiniteNumber, isPositiveNumber } from './util.mjs';

export const BARS_PER_YEAR = 6 * 365; // 4h bars: 6 per UTC day.

export function emaLast(values, period) {
  if (!Array.isArray(values) || values.length < period || period < 1) return null;
  const k = 2 / (period + 1);
  let e = 0;
  for (let i = 0; i < period; i += 1) e += values[i];
  e /= period;
  for (let i = period; i < values.length; i += 1) e = values[i] * k + e * (1 - k);
  return e;
}

export function stdev(values) {
  if (!Array.isArray(values) || values.length < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export function annualize4hVol(sigma4h) {
  return sigma4h * Math.sqrt(BARS_PER_YEAR);
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

/**
 * Trend signal for one symbol.
 * z = normalised fast/slow EMA spread; long only above the slow trend EMA, short only below it.
 */
export function computeSignal(bars, { fundingRate = null } = {}, strategy) {
  const closes = (Array.isArray(bars) ? bars : []).map((b) => b?.c).filter(isPositiveNumber);
  const need = Math.max(
    strategy.slowBars + 6,
    strategy.trendBars + 6,
    strategy.volLookbackBars + 2,
  );
  const base = {
    ready: false,
    signal: 0,
    rawSignal: 0,
    z: null,
    reason: `warming_up ${closes.length}/${need}`,
    emaFast: null,
    emaSlow: null,
    emaTrend: null,
    lastClose: closes.at(-1) ?? null,
    sigma4h: null,
    sigma4hEff: null,
    sigmaAnn: null,
    fundingRate: isFiniteNumber(fundingRate) ? fundingRate : null,
    fundingAnn: isFiniteNumber(fundingRate) ? fundingRate * 24 * 365 : null,
  };
  if (closes.length < need) return base;

  const windowCloses = closes.slice(-(strategy.volLookbackBars + 1));
  const returns = [];
  for (let i = 1; i < windowCloses.length; i += 1) {
    returns.push(Math.log(windowCloses[i] / windowCloses[i - 1]));
  }
  const sigmaRaw = stdev(returns) ?? 0;
  const sigma4hEff = Math.max(sigmaRaw, strategy.minSigma4h);
  const sigmaAnn = annualize4hVol(sigma4hEff);

  const emaFast = emaLast(closes, strategy.fastBars);
  const emaSlow = emaLast(closes, strategy.slowBars);
  const emaTrend = emaLast(closes, strategy.trendBars);
  const lastClose = closes.at(-1);
  const z = ((emaFast - emaSlow) / emaSlow) / (sigma4hEff * Math.sqrt(strategy.fastBars));

  let rawSignal = 0;
  if (z > strategy.zThreshold && lastClose > emaTrend) rawSignal = 1;
  else if (z < -strategy.zThreshold && lastClose < emaTrend) rawSignal = -1;

  let signal = rawSignal;
  let reason = rawSignal > 0 ? 'long' : rawSignal < 0 ? 'short' : 'no_signal';
  const fundingAnn = base.fundingAnn;
  if (fundingAnn !== null) {
    if (Math.abs(fundingAnn) >= strategy.fundingExitAnnualized) {
      signal = 0;
      reason = 'funding_extreme';
    } else if (rawSignal > 0 && fundingAnn > strategy.fundingBlockAnnualized) {
      signal = 0;
      reason = 'funding_pays_long';
    } else if (rawSignal < 0 && fundingAnn < -strategy.fundingBlockAnnualized) {
      signal = 0;
      reason = 'funding_pays_short';
    }
  }

  return {
    ...base,
    ready: true,
    signal,
    rawSignal,
    z,
    reason,
    emaFast,
    emaSlow,
    emaTrend,
    lastClose,
    sigma4h: sigmaRaw,
    sigma4hEff,
    sigmaAnn,
  };
}

/**
 * Turn per-symbol signals into signed target weights (fraction of equity notional).
 * Volatility targeting keeps portfolio risk small; gamma=10 MPPM penalises variance heavily.
 */
export function analyzeMarket(market, cfg) {
  const s = cfg.strategy;
  const perSymbol = new Map();

  for (const symbol of cfg.symbols) {
    const data = market.symbols.get(symbol);
    const sig = computeSignal(data?.bars ?? [], { fundingRate: data?.fundingRate ?? null }, s);
    perSymbol.set(symbol, { ...sig, price: data?.price ?? null });
  }

  const btcBars = market.btc?.bars ?? [];
  const btcSig = computeSignal(btcBars, { fundingRate: null }, s);
  const btcVolAnn = btcSig.ready ? btcSig.sigmaAnn : null;

  let riskScale = 1;
  let regime = 'normal';
  if (btcVolAnn !== null) {
    if (btcVolAnn >= s.btcFlatVol) {
      riskScale = 0;
      regime = 'flat_high_vol';
    } else if (btcVolAnn >= s.btcRiskOffVol) {
      riskScale = 0.5;
      regime = 'risk_off';
    }
  }

  const targets = new Map(cfg.symbols.map((symbol) => [symbol, 0]));
  const active = [];
  if (riskScale > 0) {
    for (const symbol of cfg.symbols) {
      const sig = perSymbol.get(symbol);
      if (sig.ready && sig.signal !== 0) active.push(symbol);
    }
  }

  const n = Math.max(1, active.length);
  for (const symbol of active) {
    const sig = perSymbol.get(symbol);
    const rawMagnitude = s.targetVol / (sig.sigmaAnn * Math.sqrt(n));
    const magnitude = Math.min(s.maxSymbolWeight, rawMagnitude) * riskScale;
    targets.set(symbol, round6(Math.sign(sig.signal) * magnitude));
  }

  let gross = 0;
  for (const w of targets.values()) gross += Math.abs(w);
  if (gross > s.maxGross && gross > 0) {
    const k = s.maxGross / gross;
    for (const [symbol, w] of targets) targets.set(symbol, round6(w * k));
  }

  return { perSymbol, btcVolAnn, riskScale, regime, active, targets };
}
