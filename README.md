[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/cafor01/clean-solana-dec22-bot/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/cafor01/clean-solana-dec22-bot/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

Link: https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998

# Clean Hourly Solana Paper Bot

Deterministic Node 22 TypeScript entry for `agent-fun/bars-replay/v1`. It imports
`runBars` from the byte-identical vendored SDK (`vendor/makefun-bars.ts`) and
keeps its own per-symbol close history from the bars in each batch.

## Strategy

- **Trend filter / ranking.** Fast EMA (8) vs slow EMA (24), 6h and 24h momentum,
  combined into a volatility-normalized score. Only positive-trend, positive-score
  symbols are eligible, cross-sectionally ranked, and at most the top 3 are held.
- **Volatility-inverse sizing.** Risk weights are proportional to 1/realized vol,
  capped at 22% per symbol (under the 25% cap), with 82% maximum exposure and an
  8% cash buffer. Entries respect `weightRoom`, available cash (never same-reply
  sell proceeds), min notional, and pool impact from `impactBps`.
- **Exits.** Trailing stop from the peak close (8%), hard stop-loss from average
  cost (7%), and trend-break exit (fast EMA below slow EMA, negative 6h momentum,
  or negative score). Positions are reconciled from `state.positions` every batch.
- **Portfolio circuit breaker.** At 12% drawdown from peak equity, liquidate and
  stay risk-off for 12 scored bars; after cooldown, re-enter only on a fresh,
  clear trend signal and reset the high-water mark.
- **Per-symbol re-entry cooldown.** 8 scored bars after a trailing/hard stop-out,
  3 after a trend-break exit.
- **Trade-count pacing.** Uses elapsed scored bars (`seq - warmupBars`) and actual
  filled trades. If fewer than 8 trades are on pace or in the trailing 72 scored
  bars, it rotates a small (~0.4% equity) liquid SOL/WETH/JITOSOL position,
  guaranteeing >= 8 trades even in flat/down markets.
- **Slippage / impact.** `max_slippage_bps` is 400 bps plus measured impact
  (capped at 1500 bps); orders with impact above 250 bps are skipped.
- **Warm-up / missing data.** Warm-up bars feed history; no orders are sent while
  `warmingUp`. Missing bars, absent positions and unpriced symbols are skipped.

## Backtest Summary

Simulator: `sim.py` (root, outside `entry/`) drives the real `entry/main.ts` over
the protocol. Docker is unavailable, so no grade-local run was used.

Full dev window (136 hourly bars, capital 10,000 USDC):

| Metric | Bot | Buy-and-hold |
| --- | ---: | ---: |
| Net PnL (USDC) | -559.974436 | -868.325030 |
| Net PnL (micro-USDC) | -559,974,436 | -868,325,030 |
| Final equity (USDC) | 9,440.025564 | 9,131.674970 |
| Max drawdown | 5.61% | 10.91% |
| Trades | 44 | 7 |

Margin over buy-and-hold: **+308.350594 USDC (+308,350,594 micro-USDC)**.
Rolling 72h windows (step 12, prior bars warm indicators): **4/6 wins** vs
buy-and-hold, minimum trades **22**, worst drawdown **4.02%**. Full report:
`backtest.md`.

## Files

- `main.ts` — strategy, deterministic erasable TypeScript.
- `vendor/makefun-bars.ts` — byte-identical copy of `kit/sdk/makefun-bars.ts`.
- `LICENSE` — MIT.
- `README.md` — this file.
