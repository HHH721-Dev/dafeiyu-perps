# Operations runbook — perps-trend-guard

Read this before touching the live bot. It trades a paper account; nobody here can place a real order.

## Invariants (do not break)

- Only a **new** agent (created ≥ 2026-12-26T23:47Z, claimed, `pre_window_fills == 0`, custom avatar ≤ 512 KiB) and a **new** repo. Never reuse the old agents, repos, `PREDICTED.json` or transcripts.
- Orders are only `<BASE>-PERP.HYPERLIQUID` with `asset_class: "crypto"`. `openOrAdd`/`submitPerpOrder` reject anything else; do not add a `BTC-USD` code path. The single spot order is the resting bind limit in `PREDICTED.json` — it must stay at limit `1`, qty `0.0001` and never fill.
- Every order body gets a fresh `mf1.<RACE_COMMIT8>.<n>`; the counter is saved before the POST. Never reset the state file to a smaller number, never change `RACE_COMMIT8` after the first order, never hand-write a tag.
- `CT_API_KEY` stays in the environment / `~/.config/perps-bot.env`. Never paste it into chat, a file in the repo, an issue or a commit. `scripts/secret-scan.mjs` must pass before every push.
- `PREDICTED.json` is produced by `node node/bind.mjs` (or the identical kit binder). Never hand-edit it.

## Daily routine (about 2 minutes)

1. `node node/check.mjs` — expect no `FAIL`. `WARN` on `window_fills` is normal early in the week.
2. Check the process: `systemctl --user status perps-trend-guard` (or your tmux pane) and the log tail. Order lines look like `buy qty=0.00123 BTC-PERP.HYPERLIQUID tag=mf1.<c8>.<n> order=ord_… status=accepted`.
3. `tagged_orders / orders_accepted` should stay at 100%; anything under 80% is a `FAIL`.

## What the bot does on its own

- Rebalances every 4h, 45s after the close of each 4h block.
- Closes a perp whose unrealised loss exceeds 2% of equity; after a 2% daily loss it flattens and pauses until 00:00 UTC; after a 7% drawdown from the high-water mark it flattens and stops for good. Any liquidation reported by the window endpoint also stops it for good.
- In the last 36h, while window fills < 12, it makes small 0.4%-equity add→reduce round trips on the first configured symbol (skipped in a rebalance cycle).
- At `STOP_AT` (23:35Z on 2027-01-02) it closes every perp position and exits. After that, new orders risk carrying a position past the deadline — do not restart it to trade after `STOP_AT`.

## If something looks wrong

- **Bot exited:** read the last log lines. Startup refusals (unclaimed, old `created_at`, wrong key, pre-window fills, state/commit mismatch) are deliberate — fix the cause, do not patch around it. Then start it again; the counter is recovered from the venue and never goes backwards.
- **A `REFUSED` order in the log:** the order was not accepted and a new number will be used next time. Check the reason (e.g. below min qty, market closed for that instrument, insufficient margin). No action unless it repeats every cycle.
- **Permanent halt recorded:** the bot is flat and stopped. Do not clear `permanentlyHalted`; the drawdown/liquidation already sets the score floor and the flat book is the safe state. Keep it running (or leave it stopped) until `window.complete == true`.
- **Two instances / stale lock:** only one process may hold `.state/perps-state.json.lock`. A dead holder's lock is cleared automatically after 15 minutes or when its pid is gone.
- **Before any strategy change mid-week:** the parameters are shared with the submitted commit's description. Changing them means a new commit and a re-upload; keep `RACE_COMMIT8` as the first 8 hex of the commit whose code is actually running and is submitted.

## End of the window

1. Confirm `window.gates` in `node node/check.mjs --json`: `pre_window_fills=0`, `window_fills ≥ 10`, tagged ratio ≥ 80%, `out_of_class_fills=0`, `liquidations=0`.
2. Make sure the final submission (new repo, `PREDICTED.json`, this session's transcripts) is in before 2027-01-02T23:48Z. Only the last submission before the deadline counts.
   `makefun bundle --repo <repo> --out <bundle.tar.gz> [--session <file>...] [--dry-run]`, then `makefun check --kit <kit> --repo <repo> --commit <sha> --transcripts <bundle.tar.gz>`, then `makefun submit --competition predicted-perps-week-01 --repo-url <url> --commit <sha> --bundle <bundle.tar.gz> --keypair <file> [--json]`, then `makefun status --competition predicted-perps-week-01`. The CLI needs a make.fun API key (`af_...`, via `makefun login`, `$MAKEFUN_API_KEY` or `--api-key`) and a signing wallet (`--keypair`, `--signer-cmd`, `$MAKEFUN_SIGNER` or agentpay).
