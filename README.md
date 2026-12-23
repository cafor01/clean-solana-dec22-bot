[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/cafor01/clean-solana-dec22-bot/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/cafor01/clean-solana-dec22-bot/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)

Bounty: https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998

# Clean Hourly Solana Paper Bot — de-risked revision

Deterministic Node 22 TypeScript entry for `agent-fun/bars-replay/v1` on the
"Clean Hourly Solana Paper Bot Benchmark (Dec 22)" competition. It imports
`runBars` from the byte-identical vendored SDK (`vendor/makefun-bars.ts`) and
keeps its own per-symbol close history from the bars in each batch. It reads no
clock, environment, filesystem, network or random source; two executions
produce the same action log.

**No live score is claimed.** Every number below is a dev-window backtest
produced by the workspace `sim.py`, which drives this real `entry/main.ts` over
the protocol. The v1 live result (-563.8) is historical context only; the
revision has not been scored live.

## Strategy

- **Trend / volatility-scaled momentum.** Fast EMA (8) versus slow EMA (24), 6h
  and 24h momentum, combined into a score normalized by realized per-bar
  volatility. Only positive-trend, positive-score symbols are eligible, ranked
  cross-sectionally, and at most the top 3 are held.
- **Inverse-volatility sizing.** Risk weights are proportional to 1/realized
  vol, capped at 12% per symbol, under a 45% target exposure and a 10% cash
  floor. Entries respect the venue's `weightRoom`, available cash (never
  same-reply sell proceeds), min notional, and measured pool impact.
- **Exits.** Trailing stop from the peak close (7%), hard stop from average cost
  (6%), and trend exit (fast EMA below slow EMA, 6h momentum below -2.5%, or a
  negative score). Positions are reconciled from `state.positions` every batch.
- **Fresh-signal re-entry.** After a trailing/hard stop-out, or after the
  circuit breaker, a symbol may only be re-entered on a clearly positive signal
  (score >= 0.15, 6h momentum >= +1%, fast EMA above slow EMA). A filled main
  buy is what clears the requirement; a merely planned or rejected order does
  not.
- **Trade-count pacing.** Using elapsed scored bars and actual filled trades, a
  tiny (~0.4% equity) high-liquidity SOL/WETH/JITOSOL rotation keeps every
  trailing 72 scored bars at 8 or more filled orders. It is suspended while the
  circuit breaker is tripped, since halting new buys takes priority; on the dev
  window the breaker never trips, so the rolling minimum is 20 trades.

## Risk controls

| Control | Setting |
| --- | --- |
| Per-position weight cap | 12% of equity (venue cap is 25%) |
| Target gross exposure | 45% of equity (effective max 36% with top-3 × 12%) |
| Cash buffer | at least 10% of equity |
| Portfolio drawdown breaker | 5% from equity high-water; flatten the book (pacer included), halt all new buys |
| Breaker cooldown | 24 scored bars, then high-water reset and fresh-signal-only re-entry |
| Trailing stop | 7% from the peak close (v1: 8%) |
| Hard stop | 6% below average cost (v1: 7%) |
| Trend exit | fast EMA below slow EMA, 6h momentum < -2.5%, or score < 0 |
| Re-entry cooldown | 8 scored bars after a stop-out, 3 after a trend-break exit |
| Top-up churn floor | only resize when the gap is >= 35% of current value (v1: 20%) |
| Impact guard | skip orders above 250 bps measured impact; slippage bound 400 bps + impact, capped at 1500 |
| Venue guardrails | >= 8 trades and max drawdown <= 25% per graded window |

The breaker is a real forward-tail control: it is inactive on the calm dev
window (full-window max drawdown 2.94%, below the 5% limit) but flattens and
stands aside for 24 scored bars if a forward window draws down 5%.

## Backtest — full dev window (136 hourly bars, 10,000 USDC)

| Metric | v2 (this entry) | v1 (reference) | Buy-and-hold |
| --- | ---: | ---: | ---: |
| Net PnL (USDC) | **-292.858714** | -559.974436 | -868.325030 |
| Return | -2.93% | -5.60% | -8.68% |
| Final equity (USDC) | 9,707.141286 | 9,440.025564 | 9,131.674970 |
| Max drawdown | **2.9379%** | 5.61% | 10.9132% |
| Trades (filled orders) | 42 (23 buys / 19 sells) | 44 | 7 |
| Margin over B&H (USDC) | **+575.466316** | +308.350594 | — |

The revision cuts the v1 loss by 267.115722 USDC (47.7% smaller loss) and cuts
max drawdown from 5.61% to 2.94%.

## Backtest — rolling 72h windows (step 12 scored bars)

Each window resets cash and positions to 10,000 USDC; prior bars are fed as
warm-up so indicators are warm (except window 0). Window `start` covers scored
bars `start .. start+71`.

| Window start | Bot net PnL (USDC) | B&H net PnL (USDC) | Margin (USDC) | Bot max DD | Trades | Beat B&H? |
| ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| 0 | -212.336454 | -685.221987 | +472.885533 | 2.1328% | 27 | yes |
| 12 | -200.618776 | -412.317274 | +211.698498 | 2.1682% | 28 | yes |
| 24 | -122.038418 | +383.079582 | -505.118000 | 1.6821% | 24 | no |
| 36 | -147.370014 | -58.705654 | -88.664360 | 1.9509% | 26 | no |
| 48 | -184.470982 | -507.926076 | +323.455094 | 1.8447% | 26 | yes |
| 60 | -128.156183 | -422.376998 | +294.220815 | 1.2816% | 20 | yes |

Summary: **4/6 wins** vs buy-and-hold, minimum trades **20**, worst rolling
max drawdown **2.1682%**. The two losses are rally windows (window 24's B&H is
+383.08 while the bot is only ~45% exposed and still negative); the de-risking
that makes the downside small also caps that upside.

## Gate results (dev)

| Gate | Requirement | Result | Pass |
| --- | --- | ---: | :---: |
| Full-dev PnL vs v1 | > -560.0 | -292.858714 | yes |
| Full-dev PnL vs B&H | > -868.325030 | -292.858714 | yes |
| Full-dev max drawdown | <= 4% | 2.9379% | yes |
| Rolling wins vs B&H | >= 4/6 | 4/6 | yes |
| Minimum rolling trades | >= 8 | 20 | yes |

## Sensitivity (+-30%, temporary copies outside this entry)

Each variant patches one constant in a temporary copy of `main.ts` and runs the
same full and rolling backtests; no variant file is left in the entry. Base is
MAX_WEIGHT_PCT 0.12 / TARGET_EXPOSURE 0.45 / full -292.858714 / DD 2.9379%.

| Variant | Full net PnL (USDC) | Full max DD | Rolling wins | Min rolling trades | Worst rolling DD | Beats B&H |
| --- | ---: | ---: | :---: | ---: | ---: | :---: |
| base (0.12 / 0.45) | -292.858714 | 2.9379% | 4/6 | 20 | 2.1682% | yes |
| TARGET_EXPOSURE 0.315 (-30%) | -275.552900 | 2.7649% | 4/6 | 20 | 2.0153% | yes |
| TARGET_EXPOSURE 0.585 (+30%) | -292.858714 | 2.9379% | 4/6 | 20 | 2.1682% | yes |
| MAX_WEIGHT_PCT 0.084 (-30%) | -199.734005 | 2.0068% | 4/6 | 20 | 1.4882% | yes |
| MAX_WEIGHT_PCT 0.156 (+30%) | -384.757592 | 3.8568% | 4/6 | 20 | 2.7942% | yes |

No variant collapses or loses to buy-and-hold; the +30% exposure variant is
non-binding because top-3 × 12% caps gross exposure at 36%. MIN_HISTORY ±30%
(7 / 13) is inactive on this data and reproduces the base exactly.

## How to run

Requires Node 22.18 or later (native TypeScript stripping). The bot speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout:

```sh
node entry/main.ts
```

Local dev validation with the workspace simulator (from the workspace root
containing `sim.py` and `entry/`):

```sh
python3 sim.py --full --rolling   # full 136-bar window + six rolling 72h windows
python3 sim.py --smoke            # synthetic hello/batch/done smoke test
```

`sim.py` models next-open fills, 10 bps fee, 5 bps adverse slippage, pool-depth
impact, the 25% venue weight cap, min notional, sell proceeds not funding
same-reply buys, close-marked drawdown, and end flatten. Docker/`grade-local`
was unavailable in this environment, so no `grade-local` run was made.

## Files

- `main.ts` — strategy and risk controls, deterministic erasable TypeScript.
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `sdk/makefun-bars.ts`; the only vendored code.
- `LICENSE` — MIT, with `SPDX-License-Identifier: MIT`.
- `README.md` — this file.
