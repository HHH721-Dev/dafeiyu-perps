// Small dependency-free helpers shared by the live bot, checks and tests.

export const PERP_SYMBOL_RE = /^[A-Z0-9]+-PERP\.HYPERLIQUID$/;
export const COIN_RE = /^[A-Z0-9]+$/;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function nowIso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isPositiveNumber(value) {
  return isFiniteNumber(value) && value > 0;
}

export function truncate(text, max = 300) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

export function coinFromPerpSymbol(symbol) {
  if (typeof symbol !== 'string' || !PERP_SYMBOL_RE.test(symbol)) return null;
  return symbol.slice(0, -'-PERP.HYPERLIQUID'.length);
}

export function isPerpSymbol(symbol) {
  return typeof symbol === 'string' && PERP_SYMBOL_RE.test(symbol);
}

/**
 * Opening orders are only ever allowed on our configured, whitelisted perps.
 * Spot coins such as BTC-USD are rejected here, which keeps out_of_class_fills at 0.
 */
export function assertPerpSymbol(symbol, allowedSymbols) {
  if (!isPerpSymbol(symbol) || !allowedSymbols.includes(symbol)) {
    throw new Error(`Refusing non-perp or non-whitelisted symbol: ${symbol}`);
  }
  return coinFromPerpSymbol(symbol);
}

export function decimalsOf(decimalString) {
  const m = /^\d+(?:\.(\d+))?$/.exec(String(decimalString).trim());
  if (!m) throw new Error(`Not a plain decimal string: ${decimalString}`);
  return m[1]?.length ?? 0;
}

/** Floor |value| to a multiple of stepStr, returning the decimal text the venue expects. */
export function floorToStep(value, stepStr) {
  if (!isFiniteNumber(value) || value <= 0) return { units: 0, value: 0, text: null };
  const decimals = decimalsOf(stepStr);
  const scale = 10 ** decimals;
  const stepUnits = Math.round(Number(stepStr) * scale);
  if (!(stepUnits > 0)) throw new Error(`Invalid step: ${stepStr}`);
  const valueUnits = Math.floor(value * scale + 1e-9);
  const units = Math.floor(valueUnits / stepUnits);
  const outValue = (units * stepUnits) / scale;
  return { units, value: outValue, text: outValue.toFixed(decimals) };
}

export function ceilToStep(value, stepStr) {
  if (!isFiniteNumber(value) || value <= 0) return { units: 0, value: 0, text: null };
  const decimals = decimalsOf(stepStr);
  const scale = 10 ** decimals;
  const stepUnits = Math.round(Number(stepStr) * scale);
  if (!(stepUnits > 0)) throw new Error(`Invalid step: ${stepStr}`);
  const valueUnits = Math.ceil(value * scale - 1e-9);
  const units = Math.ceil(valueUnits / stepUnits);
  const outValue = (units * stepUnits) / scale;
  return { units, value: outValue, text: outValue.toFixed(decimals) };
}

/** Absolute value of a position quantity while preserving the venue's exact decimal text. */
export function absQtyText(qty) {
  const s = String(qty).trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) throw new Error(`Unexpected position qty: ${qty}`);
  return s.startsWith('-') ? s.slice(1) : s;
}

export function formatFixed(value, decimals) {
  if (!isFiniteNumber(value)) throw new Error(`Not a finite number: ${value}`);
  return value.toFixed(decimals);
}

export function toFiniteNumber(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function nextUtcMidnight(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

export function parseIsoMs(value, fallback = null) {
  if (!value) return fallback;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : fallback;
}
