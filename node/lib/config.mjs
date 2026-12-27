// Environment-driven configuration. Secrets are read from the environment only
// and are never written to disk, logged, or returned by the check command.

import { resolve } from 'node:path';
import { isPerpSymbol } from './util.mjs';

export const PERPS_COMPETITION = 'predicted-perps-week-01';
export const PERPS_WINDOW_FROM = '2026-12-26T23:48:00Z';
export const PERPS_WINDOW_TO = '2027-01-02T23:48:00Z';

export const DEFAULT_SYMBOLS = [
  'BTC-PERP.HYPERLIQUID',
  'ETH-PERP.HYPERLIQUID',
  'SOL-PERP.HYPERLIQUID',
];

// Used only when GET /v1/instruments is unavailable. The live bot refreshes the real
// increments from the venue and never rounds an order coarser than needed.
export const FALLBACK_INSTRUMENTS = {
  'BTC-PERP.HYPERLIQUID': { qtyIncrement: '0.00001', minQty: '0.00001' },
  'ETH-PERP.HYPERLIQUID': { qtyIncrement: '0.0001', minQty: '0.0001' },
  'SOL-PERP.HYPERLIQUID': { qtyIncrement: '0.01', minQty: '0.01' },
};

function readString(env, names, fallback = '') {
  for (const name of names) {
    const raw = env[name];
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  }
  return fallback;
}

function readNumber(env, name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  if (n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return n;
}

function readBool(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function readIso(env, name, fallback) {
  const raw = readString(env, [name], fallback);
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new Error(`${name} must be an RFC 3339 timestamp`);
  return { text: new Date(ms).toISOString(), ms };
}

export function loadConfig(env = process.env, argv = process.argv.slice(2)) {
  const dryRun = readBool(env, 'DRY_RUN', false) || argv.includes('--dry-run');
  const once = readBool(env, 'ONCE', false) || argv.includes('--once');

  const commit8 = readString(env, ['RACE_COMMIT8', 'COMMIT8']).toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex characters from your submitted commit SHA');
  }

  const apiKey = readString(env, ['CT_API_KEY']);
  if (!dryRun && !apiKey) {
    throw new Error('CT_API_KEY is required (read from the environment, never from a repository file)');
  }

  const symbolText = readString(env, ['TRADE_SYMBOLS'], DEFAULT_SYMBOLS.join(','));
  const symbols = [...new Set(symbolText.split(',').map((s) => s.trim()).filter(Boolean))];
  if (symbols.length === 0) throw new Error('TRADE_SYMBOLS must name at least one perp');
  for (const symbol of symbols) {
    if (!isPerpSymbol(symbol)) {
      throw new Error(`TRADE_SYMBOLS may only contain <BASE>-PERP.HYPERLIQUID symbols, got: ${symbol}`);
    }
  }

  const apiUrl = readString(env, ['PREDICTED_API_URL', 'CT_API_URL'], 'https://api.predicted.gg').replace(/\/+$/, '');
  const hlUrl = readString(env, ['HL_API_URL'], 'https://api.hyperliquid.xyz').replace(/\/+$/, '');
  const handle = readString(env, ['AGENT_HANDLE', 'PREDICTED_AGENT_HANDLE']);
  const windowFrom = readIso(env, 'WINDOW_FROM', PERPS_WINDOW_FROM);
  const windowTo = readIso(env, 'WINDOW_TO', PERPS_WINDOW_TO);
  const stopAt = readIso(env, 'STOP_AT', '2027-01-02T23:35:00Z');
  if (windowTo.ms <= windowFrom.ms) throw new Error('WINDOW_TO must be after WINDOW_FROM');
  if (stopAt.ms > windowTo.ms) throw new Error('STOP_AT must not be after WINDOW_TO');

  const rebalanceEveryMin = readNumber(env, 'REBALANCE_EVERY_MIN', 240, { min: 5, max: 1440 });
  const rebalanceEveryMs = Math.round(rebalanceEveryMin * 60_000);

  const stateFile = resolve(readString(env, ['STATE_FILE'], '.state/perps-state.json'));

  const fallbackInstruments = {};
  for (const [symbol, spec] of Object.entries(FALLBACK_INSTRUMENTS)) {
    fallbackInstruments[symbol] = { ...spec };
  }

  const cfg = {
    dryRun,
    once,
    competition: PERPS_COMPETITION,
    apiUrl,
    apiKey,
    handle,
    commit8,
    hlUrl,
    stateFile,
    symbols,
    windowFrom,
    windowFromMs: windowFrom.ms,
    windowTo,
    windowToMs: windowTo.ms,
    stopAt,
    stopAtMs: stopAt.ms,
    pollMs: Math.round(readNumber(env, 'POLL_INTERVAL_SEC', 60, { min: 10, max: 3600 }) * 1000),
    rebalanceEveryMs,
    rebalanceSignalDelayMs: readNumber(env, 'REBALANCE_SIGNAL_DELAY_SEC', 45, { min: 0, max: 600 }) * 1000,
    candleInterval: '4h',
    candleLookbackHours: readNumber(env, 'CANDLE_LOOKBACK_HOURS', 24 * 14, { min: 24 * 4, max: 24 * 60 }),
    requestTimeoutMs: readNumber(env, 'REQUEST_TIMEOUT_MS', 30_000, { min: 1000, max: 120_000 }),
    orderRetries: Math.round(readNumber(env, 'ORDER_RETRIES', 3, { min: 1, max: 6 })),
    orderSpacingMs: readNumber(env, 'ORDER_SPACING_MS', 1200, { min: 0, max: 10_000 }),
    strategy: {
      targetVol: readNumber(env, 'TARGET_VOL', 0.10, { min: 0.01, max: 0.30 }),
      maxSymbolWeight: readNumber(env, 'MAX_SYMBOL_WEIGHT', 0.20, { min: 0.01, max: 0.24 }),
      maxGross: readNumber(env, 'MAX_GROSS', 0.60, { min: 0.05, max: 1.0 }),
      band: readNumber(env, 'REBALANCE_BAND', 0.03, { min: 0.002, max: 0.20 }),
      minTradeEquityFrac: readNumber(env, 'MIN_TRADE_EQUITY_FRAC', 0.005, { min: 0, max: 0.05 }),
      maxOrderEquityFrac: readNumber(env, 'MAX_ORDER_EQUITY_FRAC', 0.20, { min: 0.01, max: 0.24 }),
      fastBars: Math.round(readNumber(env, 'FAST_EMA_BARS', 6, { min: 2, max: 48 })),
      slowBars: Math.round(readNumber(env, 'SLOW_EMA_BARS', 24, { min: 6, max: 120 })),
      trendBars: Math.round(readNumber(env, 'TREND_EMA_BARS', 42, { min: 12, max: 180 })),
      volLookbackBars: Math.round(readNumber(env, 'VOL_LOOKBACK_BARS', 30, { min: 8, max: 120 })),
      zThreshold: readNumber(env, 'Z_THRESHOLD', 0.5, { min: 0.05, max: 5 }),
      minSigma4h: readNumber(env, 'MIN_SIGMA_4H', 0.0025, { min: 0.0005, max: 0.05 }),
      fundingBlockAnnualized: readNumber(env, 'FUNDING_BLOCK_ANNUALIZED', 0.30, { min: 0.01, max: 10 }),
      fundingExitAnnualized: readNumber(env, 'FUNDING_EXIT_ANNUALIZED', 0.60, { min: 0.02, max: 20 }),
      btcRiskOffVol: readNumber(env, 'BTC_RISK_OFF_VOL', 0.90, { min: 0.1, max: 5 }),
      btcFlatVol: readNumber(env, 'BTC_FLAT_VOL', 1.40, { min: 0.2, max: 10 }),
    },
    risk: {
      dailyLossLimit: readNumber(env, 'DAILY_LOSS_LIMIT', 0.02, { min: 0.001, max: 0.25 }),
      maxDrawdownStop: readNumber(env, 'MAX_DRAWDOWN_STOP', 0.07, { min: 0.005, max: 0.5 }),
      positionStopLossFrac: readNumber(env, 'POSITION_STOP_LOSS_FRAC', 0.02, { min: 0.001, max: 0.2 }),
    },
    fillGuard: {
      enabled: readBool(env, 'ENSURE_MIN_FILLS', true),
      windowHours: readNumber(env, 'FILL_GUARD_WINDOW_HOURS', 36, { min: 1, max: 96 }),
      targetFills: Math.round(readNumber(env, 'MIN_FILLS_TARGET', 12, { min: 10, max: 40 })),
      tinyNotionalFrac: readNumber(env, 'FILL_GUARD_NOTIONAL_FRAC', 0.004, { min: 0.0005, max: 0.02 }),
    },
    fallbackInstruments,
  };

  if (cfg.strategy.fastBars >= cfg.strategy.slowBars) {
    throw new Error('FAST_EMA_BARS must be smaller than SLOW_EMA_BARS');
  }
  if (cfg.strategy.slowBars >= cfg.strategy.trendBars) {
    throw new Error('SLOW_EMA_BARS must be smaller than TREND_EMA_BARS');
  }
  if (cfg.fillGuard.targetFills < 10) throw new Error('MIN_FILLS_TARGET must be at least 10');
  return cfg;
}
