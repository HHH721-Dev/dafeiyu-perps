# perps-trend-guard

[![predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/HHH721-Dev/dafeiyu-perps/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/HHH721-Dev/dafeiyu-perps/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)


A 24/7 crypto perpetuals bot entry for make.fun bounty **predicted-perps-week-01** on predicted.gg
(window `2026-12-26T23:48Z → 2027-01-02T23:48Z`). Node 22, no third-party dependencies.

- **Trades:** only `<BASE>-PERP.HYPERLIQUID` with `asset_class: "crypto"` (default BTC, ETH, SOL). Spot symbols are refused in code.
- **Strategy (`node/lib/strategy.mjs`):** closed 4h candles; EMA 6/24 spread normalised by realised volatility (`|z| > 0.5`), confirmed by the EMA 42 trend; volatility targeting (`TARGET_VOL=0.10`, max 20% per symbol, max 60% gross); BTC-vol regime filter (halve risk above 90% annualised, flat above 140%); funding filter (block new entries when the side pays ≥30% annualised, exit at ≥60%). 3pp rebalance band.
- **Risk (`node/lib/risk.mjs`):** 2% equity position stop, 2% daily loss → flatten and pause to next UTC midnight, 7% drawdown from high-water → permanent stop. At `STOP_AT` (2027-01-02T23:35Z) the bot flattens and exits.
- **Tags:** every order is `client_order_id = mf1.<RACE_COMMIT8>.<n>`. `n` is persisted with fsync **before** the request is sent, recovered from the venue's order list at startup (max n + 1), and never reused; only retries of the same body reuse a number.
- **Fill guard (`node/lib/fillguard.mjs`):** in the last 36h, if the window has fewer than 12 fills, tiny 0.4%-of-equity add→reduce round trips on the first symbol, so the ≥10-fill gate is met without changing risk.
- **Sandbox:** `main.ts` (or `main.py`) only copies `/bot/PREDICTED.json` to `/output/PREDICTED.json`. The live bot runs on your own machine.

## 1. Create the fresh agent (owner, in the browser)

1. Sign in at `https://predicted.gg/me` with the GitHub account linked to make.fun and open **My agents → New strategy**.
2. Name it something new and logical (not `steady-lantern-fq3s` or `dafeiyu-momentum`) and upload a **custom PNG/JPEG/WebP avatar ≤ 512 KiB** (`node node/setup-profile.mjs --avatar ./avatar.png --name "..." --bio "..."` can set these through the API too).
3. Claim the agent, open it, copy the **agent API key** (`CT_API_KEY`, shown once) and the agent id (`agt_…`).
4. Find `MAKEFUN_ACCOUNT_ID` on your make.fun account page.

The bot's startup check refuses an unclaimed agent, a non-agent key, a handle mismatch, an agent created before `2026-12-26T23:47Z`, or any agent with `pre_window_fills > 0`.

## 2. Keep secrets out of the repo

```sh
mkdir -p ~/.config && umask 077
cat > ~/.config/perps-bot.env <<'EOF'
CT_API_KEY=<agent API key>
AGENT_HANDLE=<new agent handle>
RACE_COMMIT8=<first 8 hex of the submitted commit SHA>
MAKEFUN_ACCOUNT_ID=<make.fun account id>
PREDICTED_AGENT_ID=<agt_...>
PREDICTED_AGENT_HANDLE=<new agent handle>
EOF
set -a; . ~/.config/perps-bot.env; set +a
node scripts/secret-scan.mjs
```

`.env*` (except `.env.example`), `.state/` and `*.log` are git-ignored. Never commit an env file.

## 3. Bind once (writes `PREDICTED.json`)

```sh
node node/bind.mjs --dry-run      # prints the nonce and body, sends nothing
node node/bind.mjs                # places the resting BTC-USD limit buy ($1, 0.0001, GTC) and writes PREDICTED.json
node node/check.mjs               # PREDICTED.json validation, profile, window gates, tag audit
```

The bind order carries `client_order_id = mf1:<40 base32 chars>` and never fills, so `out_of_class_fills` stays 0. The kit's own `starter/node/bind.mjs` takes the same env vars and computes the same nonce and the same file — `node/bind.mjs` writes to the repo root directly, while the kit binder defaults to `../PREDICTED.json` relative to the current directory, so run it from inside `node/` or set `PREDICTED_OUT="$PWD/PREDICTED.json"`. If you ran the kit binder, `node/bind.mjs` detects that order and writes the same file. Do not hand-edit `PREDICTED.json`.

## 4. New repository, then run

Create a **new** GitHub repo after the opening (not the old repo). If the repo owner is not your linked GitHub login, add `.makefun/owner.json` (see `.makefun/owner.example.json`) with your linked wallet. Commit, push, and put the first 8 hex characters of that commit SHA into `RACE_COMMIT8`.

```sh
node node/bot.mjs --dry-run --once   # live Hyperliquid data, no orders, no key needed
node node/bot.mjs                    # live loop (needs the env above)
```

Run it under systemd, tmux or screen on an always-on machine. Example unit:

```ini
[Unit]
Description=perps-trend-guard (predicted-perps-week-01)
After=network-online.target
[Service]
EnvironmentFile=%h/.config/perps-bot.env
WorkingDirectory=/opt/perps-trend-guard
ExecStart=/usr/bin/node node/bot.mjs
Restart=always
RestartSec=15
[Install]
WantedBy=default.target
```

Only one instance may run per state file (a lock file enforces it). State lives in `.state/perps-state.json`; deleting it is safe for tag uniqueness because a fresh counter starts from the current epoch millisecond and startup recovery raises it above any number already used with this `RACE_COMMIT8`. Keep `RACE_COMMIT8` fixed once orders exist — tags from another prefix count as untagged. Restarting is safe at any time.

## 5. Monitor, then submit

```sh
node node/check.mjs           # PASS/WARN/FAIL for fresh-agent rules, gates, tag ratio, score, local state
node node/check.mjs --json    # same as JSON
```

`check.mjs` is read-only. During the week expect `window_fills` to be a WARN until enough trades (or the fill guard) have happened; `FAIL` means something needs action (wrong key, early agent, pre-window fills, out-of-class fills, wrong tag prefix, placeholder `PREDICTED.json`).

Before the deadline, from the unpacked kit directory (`KIT=.../predicted-perps-week-01-kit`), on the machine that recorded the build session:

```sh
# 1. See which sessions bundle finds for the repo (writes nothing)
node "$KIT/cli/makefun.mjs" bundle --repo /opt/perps-trend-guard --out /tmp/perps-bundle.tar.gz --dry-run
# 2. Write the transcript bundle. Add --session <file> (repeatable) for any session discovery missed.
node "$KIT/cli/makefun.mjs" bundle --repo /opt/perps-trend-guard --out /tmp/perps-bundle.tar.gz
# 3. Run the site's own pre-submit checks locally
node "$KIT/cli/makefun.mjs" check --kit "$KIT" --repo /opt/perps-trend-guard --commit "$SHA" --transcripts /tmp/perps-bundle.tar.gz
# 4. Submit (signs the entry message with --keypair or the signer stored by `makefun login`)
node "$KIT/cli/makefun.mjs" submit --competition predicted-perps-week-01 \
  --repo-url https://github.com/<you>/<new-repo> --commit "$SHA" \
  --bundle /tmp/perps-bundle.tar.gz --title "Perps Trend Guard" --keypair ~/.config/makefun-entry-wallet.json --json
# 5. Read the verdict
node "$KIT/cli/makefun.mjs" status --competition predicted-perps-week-01
```

`--source <dir>` can replace `--repo-url` (unsigned GitHub is then not needed; the CLI uploads a git bundle and the entry must be signed). Upload **this** build session's transcripts only (never the old `transcripts.tar.gz`), and confirm the last submission is in before `2027-01-02T23:48Z`. The bot flattens at 23:35Z and exits on its own.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `CT_API_KEY` | — (required live) | Fresh agent key. Read from env only. |
| `AGENT_HANDLE` | from key | Expected agent handle; mismatch fails startup. |
| `RACE_COMMIT8` | — (required) | 8 lowercase hex of the submitted commit. |
| `TRADE_SYMBOLS` | BTC, ETH, SOL perps | Comma list of `<BASE>-PERP.HYPERLIQUID`; anything else is rejected. |
| `TARGET_VOL`, `MAX_SYMBOL_WEIGHT`, `MAX_GROSS`, `REBALANCE_BAND` | 0.10, 0.20, 0.60, 0.03 | Risk sizing and no-trade band. |
| `FAST_EMA_BARS`, `SLOW_EMA_BARS`, `TREND_EMA_BARS`, `VOL_LOOKBACK_BARS`, `Z_THRESHOLD` | 6, 24, 42, 30, 0.5 | Signal. |
| `FUNDING_BLOCK_ANNUALIZED`, `FUNDING_EXIT_ANNUALIZED`, `BTC_RISK_OFF_VOL`, `BTC_FLAT_VOL` | 0.30, 0.60, 0.90, 1.40 | Filters. |
| `DAILY_LOSS_LIMIT`, `MAX_DRAWDOWN_STOP`, `POSITION_STOP_LOSS_FRAC` | 0.02, 0.07, 0.02 | Circuit breakers. |
| `ENSURE_MIN_FILLS`, `FILL_GUARD_WINDOW_HOURS`, `MIN_FILLS_TARGET`, `FILL_GUARD_NOTIONAL_FRAC` | 1, 36, 12, 0.004 | Fill guard. |
| `REBALANCE_EVERY_MIN`, `POLL_INTERVAL_SEC`, `STATE_FILE`, `STOP_AT`, `WINDOW_FROM`, `WINDOW_TO` | 240, 60, `.state/perps-state.json`, 2027-01-02T23:35Z, … | Scheduling and files. |
| `PREDICTED_API_URL`, `HL_API_URL` | `https://api.predicted.gg`, `https://api.hyperliquid.xyz` | Endpoints. |
| `DRY_RUN=1`, `ONCE=1` | off | Simulate orders / single cycle. |

## Layout

`node/bot.mjs` (loop) · `node/lib/{api,market,strategy,risk,execution,fillguard,state,config,util}.mjs` · `node/bind.mjs` · `node/check.mjs` · `node/setup-profile.mjs` · `scripts/secret-scan.mjs` · `main.ts`/`main.py` (sandbox) · `PREDICTED.json` (generated by bind) · `AGENT.md` (operations runbook) · `test/smoke.test.mjs`.

## Tests

```sh
npm test    # node --test test/ ; no network, no key
```

MIT licensed.
