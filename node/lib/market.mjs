// Public Hyperliquid market data (no key): mid prices, hourly funding and 4h candles.
// predicted.gg serves no quotes, so the bot brings its own data.

import { coinFromPerpSymbol, isFiniteNumber, isPositiveNumber, sleep } from './util.mjs';

async function postInfo(hlUrl, payload, { fetchImpl = globalThis.fetch, timeoutMs = 15_000, attempts = 3 } = {}) {
  const url = `${hlUrl.replace(/\/+$/, '')}/info`;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const retryable = res.status === 429 || res.status === 503 || res.status >= 500;
        const err = new Error(`Hyperliquid HTTP ${res.status} for ${payload?.type ?? 'request'}`);
        err.fatal = !retryable;
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastError = err;
      if (err.fatal || attempt >= attempts) throw err;
      await sleep(400 * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}

export function parseClosedBars(raw, nowMs) {
  if (!Array.isArray(raw)) return [];
  const byOpen = new Map();
  for (const b of raw) {
    const t = Number(b?.t);
    const T = Number(b?.T);
    const c = Number(b?.c);
    const o = Number(b?.o);
    const h = Number(b?.h);
    const l = Number(b?.l);
    const v = Number(b?.v ?? 0);
    if (![t, T, c, o, h, l].every(Number.isFinite)) continue;
    if (!(c > 0) || !(o > 0)) continue;
    if (!(T < nowMs)) continue; // Keep only candles that have already closed.
    byOpen.set(t, { t, T, o, h, l, c, v });
  }
  return [...byOpen.values()].sort((a, b) => a.t - b.t).slice(-200);
}

/**
 * Fetch everything the strategy needs in one snapshot.
 * Returns { nowMs, symbols: Map<symbol, {coin, price, bars, fundingRate}>, btc: {coin, bars, price} }.
 */
export async function fetchMarket(cfg, nowMs = Date.now(), fetchImpl = globalThis.fetch, options = {}) {
  const hlUrl = cfg.hlUrl;
  const opts = { fetchImpl, timeoutMs: cfg.requestTimeoutMs ?? 15_000, ...options };
  const symbols = cfg.symbols;
  const coins = [...new Set([...symbols.map(coinFromPerpSymbol), 'BTC'])];

  const startTime = nowMs - cfg.candleLookbackHours * 3_600_000;
  const candleReqs = coins.map((coin) =>
    postInfo(
      hlUrl,
      { type: 'candleSnapshot', req: { coin, interval: cfg.candleInterval, startTime, endTime: nowMs } },
      opts,
    ),
  );

  const [mids, metaAndCtxs, ...candleLists] = await Promise.all([
    postInfo(hlUrl, { type: 'allMids' }, opts),
    postInfo(hlUrl, { type: 'metaAndAssetCtxs' }, opts),
    ...candleReqs,
  ]);

  const ctxByCoin = new Map();
  if (Array.isArray(metaAndCtxs) && metaAndCtxs.length >= 2) {
    const universe = metaAndCtxs[0]?.universe;
    const ctxs = metaAndCtxs[1];
    if (Array.isArray(universe) && Array.isArray(ctxs)) {
      for (let i = 0; i < universe.length && i < ctxs.length; i += 1) {
        if (universe[i]?.name) ctxByCoin.set(universe[i].name, ctxs[i]);
      }
    }
  }

  const barsByCoin = new Map();
  coins.forEach((coin, idx) => {
    barsByCoin.set(coin, parseClosedBars(candleLists[idx], nowMs));
  });

  const priceFor = (coin) => {
    const ctx = ctxByCoin.get(coin);
    const candidates = [mids?.[coin], ctx?.midPx, ctx?.markPx];
    for (const candidate of candidates) {
      const n = Number(candidate);
      if (isPositiveNumber(n)) return n;
    }
    return null;
  };

  const fundingFor = (coin) => {
    const rate = Number(ctxByCoin.get(coin)?.funding);
    return isFiniteNumber(rate) ? rate : null;
  };

  const perSymbol = new Map();
  for (const symbol of symbols) {
    const coin = coinFromPerpSymbol(symbol);
    perSymbol.set(symbol, {
      coin,
      price: priceFor(coin),
      bars: barsByCoin.get(coin) ?? [],
      fundingRate: fundingFor(coin),
    });
  }

  return {
    nowMs,
    symbols: perSymbol,
    btc: {
      coin: 'BTC',
      price: priceFor('BTC'),
      bars: barsByCoin.get('BTC') ?? [],
      fundingRate: null,
    },
  };
}
