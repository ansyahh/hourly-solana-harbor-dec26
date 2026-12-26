# Hourly Solana Harbor

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/ansyahh/hourly-solana-harbor-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/ansyahh/hourly-solana-harbor-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic hourly trading bot for the make.fun bounty
[Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2),
speaking the agent-fun/bars-replay/v1 protocol over stdin/stdout.
Node 22, standard library only, single file (`main.ts`).

## Strategy

- **Absolute momentum gate:** real size only in assets trending up on
  6h, 18h, and 42h horizons at once, above their slow EMA, with the
  strength persisting for at least 6 consecutive bars.
- **Risk-adjusted rotation:** candidates are ranked by blended momentum
  per unit of hourly volatility; the top names are weighted by score
  under a per-name cap below the 25% limit.
- **Breadth-scaled exposure:** total exposure grows with how many assets
  qualify and with the median asset's 18h momentum; a falling median
  caps exposure hard.
- **Hysteresis:** held positions that still pass a looser hold gate keep
  their size instead of being sold on one noisy bar.
- **Risk guards:** vol-scaled hard/trailing stops on real positions,
  portfolio drawdown guard that shrinks exposure, cooldowns after
  exits, a 6-bar rebalance clock and deadbands against fee churn.
- **Probe book:** when nothing qualifies, four micro positions (~0.9%
  each) are held sticky, and a late micro-trade safeguard keeps the
  minimum trade count without betting on a falling tape.

No randomness and no clock: two runs on the same bars produce identical
order logs.
