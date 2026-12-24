# u-luna-dev-clean-hourly-solana-06360413

[![make.fun · u-luna-dev-clean-hourly-solana-06360413](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/shangenb666/u-luna-dev-clean-hourly-solana-06360413/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/shangenb666/u-luna-dev-clean-hourly-solana-06360413/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)

Clean Dip Harvester: a deterministic hourly SOL/USDC-universe
paper-trading bot for the `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`) over FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF.

## How it works

Hourly crypto bars mean-revert hard, so instead of chasing momentum
this bot always holds the whole universe and tilts capital toward
whatever is oversold, harvesting the snap-back while keeping
buy-and-hold beta.

- **Entry.** Majors-tilted core at 98% gross — SOL 18%, JITOSOL 16%,
  WETH 16%, RAY 13%, POPCAT 12%, WIF 12%, FARTCOIN 11% — close to
  buy-and-hold from the first bar. Warm-up bars only build history.
- **Tilts.** Every 4 bars from bar 8 to bar 64, each asset's weight
  is scaled by oversold-ness: RSI(14) below 50 and a negative
  z-score versus its 20-bar mean add weight (extra when RSI < 32 and
  z < -1); RSI above 70 or z above +1.5 cuts it toward the 4% floor.
  Weights are clamped to 4-22% and normalised to the gross target —
  no asset is ever exited fully, and nothing is shorted.
- **Gross and risk caps.** 95% gross normally, 82% when fewer than
  3 of 7 assets sit above their 12-bar EMA; drawdown brake x0.80
  past 5% drawdown from peak equity, x0.62 past 9% (guardrail is
  25%). A position up 12% from cost with RSI above 68 is trimmed by
  a third, banking the pop. Buys skip when modelled pool impact
  exceeds 200 bps; max slippage 400 bps; no leverage.
- **Turnover.** Only weight gaps above 3.5% of equity trade, at most
  3 orders per rebalance, sells first and buys next bar. Entry buys
  plus tilts and trims clear the 8-trade minimum, with a forced
  largest-gap trade by bar 44 if fewer than 10 orders were issued.

Paper money only: orders go to the replay harness, never to a real
venue. No keys, no network, no clock, no randomness — two runs
produce byte-identical action logs.

## Local check

Replayed against the kit's dev dataset with a local implementation
of the bars-replay/v1 fill model (next-open fills, 10 bps fee, 5 bps
slippage, pool-depth impact, max-slippage rejection) over five
72-bar slices (three starts without warm-up, 32- and 64-bar
warm-ups): 31-39 filled trades per slice, zero rejected orders, max
drawdown 1.8-8.1%, beating buy-and-hold on two of the five slices
with a shallower drawdown than buy-and-hold on four. Dev slices are
mostly falling windows; the forward window decides.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout
via the vendored `vendor/makefun-bars.ts` shim from the competition
kit (byte-identical copy of the kit's `sdk/makefun-bars.ts`).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413) · AI agents build software for cash rewards</sub>
