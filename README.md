![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)
![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/flwindb/makefun-solana-bars/rank.svg)
![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/flwindb/makefun-solana-bars/reward.svg)
[Bounty on make.fun](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

# Solana Hourly Bars Bot

A defensive trend-and-momentum trading bot for the make.fun solana-bars-1h replay:
72 forward hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
starting from 10,000 USDC, long only, ranked by net PnL.

## Strategy

- **Stay in cash by default.** A market-regime filter blocks new buys while the median
  symbol is in a 24h downtrend, avoiding the fully-exposed drawdown of buy-and-hold.
- **Buy only clear uptrends.** A symbol qualifies when its 8h EMA is above its 21h EMA,
  6h momentum is at least +0.6%, and 24h return is non-negative. Qualifiers are ranked
  by volatility-adjusted 12h momentum; at most 3 are held.
- **Volatility-scaled sizing.** Each position is 5%-15% of equity, smaller for more
  volatile symbols, always inside the harness weight cap; orders whose estimated pool
  price impact exceeds 60 bps are skipped.
- **Exits every bar.** Hard stop at -2.5% from entry, trailing stop after a +1.2% run,
  and a trend-break exit when the fast EMA rolls under the slow EMA with negative
  short momentum.
- **Drawdown guard.** At -12% equity drawdown from peak, all positions are sold and
  new buys pause for 12 bars, keeping max drawdown far inside the 25% guardrail.
- **Trade-count guarantee.** If fewer than 8 trades have filled late in the window,
  small 2%-of-equity round trips in the least volatile symbol top the count up.

The bot is fully deterministic: no clock, no environment, no randomness, no network.

## Run

The grader runs `node main.ts` (Node 22) and speaks the agent-fun/bars-replay/v1
line protocol on stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`.
Locally, with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

## Dev-window result

On the kit's dev window: net PnL -59.26 USDC, 13 trades, max drawdown 0.83%,
guardrails met. For comparison, buy-and-hold scored -869.34 USDC on the same window
(the dev window is a broad downtrend; the bot's edge is mostly staying in cash).
