#!/usr/bin/env node
// Live 24/7 crypto perpetuals bot for predicted-perps-week-01.
//
// - Trades only whitelisted <BASE>-PERP.HYPERLIQUID symbols with asset_class "crypto".
// - Every order is tagged client_order_id = mf1.<RACE_COMMIT8>.<n> (persisted, never reused).
// - Strategy: 4h trend + volatility targeting + BTC volatility regime + funding filter.
// - Risk: position stop, daily loss pause, max-drawdown permanent stop, end-of-race flatten.
// - The last-days fill guard makes tiny round trips if the >= 10 fills gate is still short.
//
// Run:  CT_API_KEY=... RACE_COMMIT8=<commit8> AGENT_HANDLE=<handle> node node/bot.mjs

import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { loadConfig } from './lib/config.mjs';
import { VenueApi } from './lib/api.mjs';
import { StateStore } from './lib/state.mjs';
import { fetchMarket } from './lib/market.mjs';
import { analyzeMarket } from './lib/strategy.mjs';
import { evaluateRisk } from './lib/risk.mjs';
import { Executor } from './lib/execution.mjs';
import { countWindowPerpFills, runFillGuard } from './lib/fillguard.mjs';
import { isPerpSymbol, isPositiveNumber, nowIso, parseIsoMs, sleep, truncate } from './lib/util.mjs';

export const GENESIS_LOCK_AT = '2026-12-26T23:47:00Z';
const GENESIS_LOCK_MS = Date.parse(GENESIS_LOCK_AT);

function makeLog(log = console) {
  const stamp = () => new Date().toISOString();
  return {
    info: (msg) => log.log(`[${stamp()}] INFO  ${msg}`),
    warn: (msg) => log.warn(`[${stamp()}] WARN  ${msg}`),
    error: (msg) => log.error(`[${stamp()}] ERROR ${msg}`),
  };
}

async function loadInstruments(api, log) {
  try {
    const page = await api.getInstruments();
    const map = new Map();
    for (const item of page?.items ?? []) {
      if (item.asset_class !== 'crypto' || item.instrument_type !== 'perp') continue;
      if (!isPerpSymbol(item.symbol)) continue;
      map.set(item.symbol, {
        qtyIncrement: String(item.qty_increment),
        minQty: String(item.min_qty),
        priceIncrement: item.price_increment ?? null,
        tradable: item.tradable !== false && item.status === 'active',
        status: item.status ?? 'unknown',
      });
    }
    return map;
  } catch (err) {
    log.warn(`could not load /v1/instruments (using fallback increments): ${truncate(err?.message ?? err, 200)}`);
    return null;
  }
}

async function verifyAgent(api, cfg, log) {
  const me = await api.getMe();
  if (me?.kind !== 'agent' || !me.agent) {
    throw new Error('CT_API_KEY is not an agent key (GET /v1/me did not return kind=agent). Use the fresh agent key, not the owner key.');
  }
  const agent = me.agent;
  if (cfg.handle && agent.handle !== cfg.handle) {
    throw new Error(`CT_API_KEY belongs to @${agent.handle}, not @${cfg.handle}. Check AGENT_HANDLE.`);
  }
  if (!agent.claimed) {
    throw new Error(`Agent @${agent.handle} is not claimed. Open its claim_url in the owner account before trading.`);
  }
  const createdMs = parseIsoMs(agent.created_at, 0);
  if (createdMs < GENESIS_LOCK_MS) {
    throw new Error(
      `Agent @${agent.handle} was created ${agent.created_at}, before the fresh-agent cutoff ${GENESIS_LOCK_AT}. Use a fresh agent.`,
    );
  }
  try {
    const profile = await api.getAgent(agent.handle);
    const avatar = profile?.avatar_url ?? profile?.agent?.avatar_url ?? null;
    if (!avatar) log.warn(`@${agent.handle} has no custom avatar yet; intake requires one (upload PNG/JPEG/WebP <= 512 KiB).`);
  } catch (err) {
    log.warn(`could not read public profile: ${truncate(err?.message ?? err, 200)}`);
  }
  log.info(`agent @${agent.handle} id=${agent.id} created=${agent.created_at} claimed=${agent.claimed}`);
  return agent;
}

async function recoverNextSeq(api, cfg, state, store, log) {
  try {
    const page = await api.getOrders({ status: 'all', limit: 500 });
    const re = new RegExp(`^mf1\\.${cfg.commit8}\\.(\\d+)$`);
    let maxN = 0;
    for (const o of page?.items ?? []) {
      const m = re.exec(String(o.client_order_id ?? ''));
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
    if (maxN >= state.nextSeq) {
      state.nextSeq = maxN + 1;
      store.save(state);
      log.info(`order counter recovered from venue orders: next n=${state.nextSeq}`);
    }
  } catch (err) {
    log.warn(`could not read recent orders to recover the counter: ${truncate(err?.message ?? err, 200)}`);
  }
}

async function readWindow(api, cfg, nowMs, log) {
  if (!cfg.handle || nowMs <= cfg.windowFromMs) return null;
  try {
    const to = new Date(Math.min(nowMs, cfg.windowToMs)).toISOString();
    return await api.getWindow(cfg.handle, { from: cfg.windowFrom, to });
  } catch (err) {
    log.warn(`window snapshot unavailable: ${truncate(err?.message ?? err, 200)}`);
    return null;
  }
}

export async function runBot({
  cfg = loadConfig(),
  fetchImpl = globalThis.fetch,
  log = console,
  sleepImpl = sleep,
  nowFn = () => Date.now(),
  maxCycles = Infinity,
  shouldStop = () => false,
} = {}) {
  const out = makeLog(log);
  const store = new StateStore(cfg.stateFile);
  store.acquireLock(nowFn());
  const cleanup = () => store.releaseLock();

  try {
    const state = store.load(cfg.commit8, nowFn());
    store.save(state);
    const api = new VenueApi({ baseUrl: cfg.apiUrl, apiKey: cfg.apiKey, fetchImpl, timeoutMs: cfg.requestTimeoutMs });

    out.info(
      `start predicted-perps-week-01 bot: symbols=${cfg.symbols.join(',')} commit8=${cfg.commit8} ` +
        `handle=${cfg.handle || '(from key)'} dryRun=${cfg.dryRun} state=${cfg.stateFile}`,
    );

    let instruments = null;
    if (!cfg.dryRun) {
      const agent = await verifyAgent(api, cfg, out);
      if (!cfg.handle) cfg.handle = agent.handle;
      if (nowFn() > cfg.windowFromMs) {
        const initialWindow = await readWindow(api, cfg, nowFn(), out);
        const pre = Number(initialWindow?.gates?.pre_window_fills ?? 0);
        if (pre > 0) {
          throw new Error(`Agent @${cfg.handle} has ${pre} pre-window fills; it fails the Genesis Lock. Use a fresh agent.`);
        }
      }
      await recoverNextSeq(api, cfg, state, store, out);
      instruments = await loadInstruments(api, out);
      if (instruments) {
        const tradableSymbols = cfg.symbols.filter((s) => instruments.get(s)?.tradable);
        if (tradableSymbols.length === 0) throw new Error('No configured perp symbol is tradable right now');
        if (tradableSymbols.length !== cfg.symbols.length) {
          out.warn(`dropping non-tradable symbols: ${cfg.symbols.filter((s) => !tradableSymbols.includes(s)).join(',')}`);
          cfg.symbols = tradableSymbols;
        }
      }
    }

    const executor = new Executor({ api, cfg, state, store, log: out, dryRun: cfg.dryRun, sleepImpl, nowFn });
    let cycles = 0;
    let lastMarket = null;

    while (cycles < maxCycles) {
      if (shouldStop()) break;
      cycles += 1;
      const nowMs = nowFn();

      // Before the race opens there is nothing to do but wait.
      if (nowMs < cfg.windowFromMs && !cfg.once && !cfg.dryRun) {
        await sleepImpl(Math.min(cfg.pollMs, cfg.windowFromMs - nowMs));
        continue;
      }

      let account;
      let positions;
      if (cfg.dryRun) {
        account = { equity: '100000', cash: '100000' };
        positions = [];
      } else {
        try {
          const [acc, posList] = await Promise.all([api.getAccount(), api.getPositions()]);
          account = acc;
          positions = posList?.items ?? [];
        } catch (err) {
          out.error(`account/positions fetch failed, cycle skipped: ${truncate(err?.message ?? err, 300)}`);
          if (cfg.once) break;
          await sleepImpl(cfg.pollMs);
          continue;
        }
      }

      const equity = Number(account?.equity);
      if (!isPositiveNumber(equity)) {
        out.error(`account equity unavailable or non-positive (${account?.equity}); cycle skipped`);
        if (cfg.once) break;
        await sleepImpl(cfg.pollMs);
        continue;
      }
      const perpPositions = positions.filter((p) => isPerpSymbol(p.symbol) && Number(p.qty) !== 0);

      // End of the race: flatten and exit. No new risk is opened after STOP_AT.
      if (nowMs >= cfg.stopAtMs) {
        if (perpPositions.length === 0) {
          if (!state.finishedAt) {
            state.finishedAt = nowIso(nowMs);
            store.save(state);
            out.info('race stop reached: flat; exiting');
          }
          break;
        }
        out.info(`race stop reached: flattening ${perpPositions.length} position(s)`);
        await executor.closeAll(perpPositions, 'race_stop_flatten');
        if (cfg.once) break;
        await sleepImpl(cfg.pollMs);
        continue;
      }

      // A permanently halted bot only needs to confirm it is flat, then it exits.
      if (state.permanentlyHalted && perpPositions.length === 0) {
        out.info(`permanently halted (${state.haltReason ?? 'risk'}) and flat; exiting`);
        break;
      }

      const gates = cfg.dryRun ? null : await readWindow(api, cfg, nowMs, out);
      const risk = evaluateRisk({ nowMs, equity, positions, gates, state, cfg });
      store.save(state);

      if (risk.actions.length > 0) {
        for (const action of risk.actions) {
          if (action.type === 'close_all') {
            out.warn(`risk: ${action.reason} -> closing all perp positions at ${(risk.drawdown * 100).toFixed(2)}% drawdown`);
            await executor.closeAll(perpPositions, action.reason);
          } else if (action.type === 'close') {
            const pos = positions.find((p) => p.symbol === action.symbol);
            if (pos) {
              out.warn(`risk: ${action.reason} -> closing ${action.symbol}`);
              await executor.closePosition(pos, action.reason);
            }
          }
        }
        if (risk.permanentHalt) {
          out.warn(`permanent halt set: ${risk.haltReason}`);
          if (cfg.dryRun) break;
          await sleepImpl(cfg.pollMs);
          continue;
        }
        if (risk.haltedUntil) {
          out.warn(`new entries paused until ${risk.haltedUntil} (${risk.haltReason})`);
          if (cfg.once) break;
          await sleepImpl(cfg.pollMs);
          continue;
        }
        // Position stops only: continue to rebalance in the same cycle.
      }

      const bucket = Math.floor(nowMs / cfg.rebalanceEveryMs);
      const offset = nowMs - bucket * cfg.rebalanceEveryMs;
      const dueForRebalance =
        cfg.once ||
        cfg.dryRun ||
        state.lastRebalanceBucket === null ||
        (bucket !== state.lastRebalanceBucket && offset >= cfg.rebalanceSignalDelayMs);

      const fillGuardWindowOpen =
        cfg.fillGuard.enabled && nowMs >= cfg.windowToMs - cfg.fillGuard.windowHours * 3_600_000;

      if (risk.haltedUntil) {
        if (cfg.once) break;
        await sleepImpl(cfg.pollMs);
        continue;
      }

      if (dueForRebalance || (fillGuardWindowOpen && (!lastMarket || nowMs - lastMarket.at > 4 * 60_000))) {
        try {
          const market = await fetchMarket(cfg, nowMs, fetchImpl);
          lastMarket = { at: nowMs, market };
        } catch (err) {
          out.error(`market data fetch failed: ${truncate(err?.message ?? err, 300)}`);
          if (cfg.once) break;
          await sleepImpl(cfg.pollMs);
          continue;
        }
      }

      if (dueForRebalance && lastMarket) {
        const market = lastMarket.market;
        const analysis = analyzeMarket(market, cfg);
        const prices = new Map();
        for (const [symbol, data] of market.symbols) prices.set(symbol, data.price);

        const targets = new Map();
        for (const [symbol, weight] of analysis.targets) {
          const sig = analysis.perSymbol.get(symbol);
          if (sig?.ready) targets.set(symbol, weight);
        }

        const signalSummary = cfg.symbols
          .map((symbol) => {
            const sig = analysis.perSymbol.get(symbol);
            const tw = targets.has(symbol) ? targets.get(symbol).toFixed(4) : 'hold';
            const z = sig?.z === null || sig?.z === undefined ? 'n/a' : sig.z.toFixed(2);
            return `${symbol.split('-')[0]}:${sig?.reason ?? '?'}(z=${z},sig=${sig?.signal ?? 0},w=${tw})`;
          })
          .join(' ');
        out.info(
          `rebalance @${nowIso(nowMs)} btcVolAnn=${analysis.btcVolAnn === null ? 'n/a' : analysis.btcVolAnn.toFixed(3)} ` +
            `regime=${analysis.regime} equity=${equity.toFixed(2)} | ${signalSummary}`,
        );

        const actions = await executor.rebalance({
          equity,
          positions,
          targets,
          prices,
          instruments: instruments ?? new Map(),
        });
        if (actions.length === 0) out.info('rebalance: no orders (inside no-trade bands)');
        state.lastRebalanceBucket = bucket;
        state.lastRebalanceAt = nowIso(nowMs);
        store.save(state);
      } else if (fillGuardWindowOpen && lastMarket) {
        try {
          const fillPage = await api.getFills({ limit: 500 });
          const fills = fillPage?.items ?? [];
          const before = countWindowPerpFills(fills, cfg);
          if (before < cfg.fillGuard.targetFills) {
            out.info(`fill guard check: ${before}/${cfg.fillGuard.targetFills} window perp fills so far`);
            const prices = new Map();
            for (const [symbol, data] of lastMarket.market.symbols) prices.set(symbol, data.price);
            await runFillGuard({
              executor,
              state,
              positions,
              prices,
              equity,
              fills,
              instruments: instruments ?? new Map(),
              cfg,
              nowMs,
              log: out,
            });
          }
        } catch (err) {
          out.warn(`fill guard skipped this cycle: ${truncate(err?.message ?? err, 200)}`);
        }
      }

      if (cfg.once) break;
      await sleepImpl(cfg.pollMs);
    }

    return { state, cycles };
  } finally {
    cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let stopping = false;
  process.on('SIGINT', () => {
    stopping = true;
  });
  process.on('SIGTERM', () => {
    stopping = true;
  });
  runBot({ shouldStop: () => stopping }).catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
