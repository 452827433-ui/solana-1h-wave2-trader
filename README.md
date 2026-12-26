# solana-1h-wave2-trader

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/452827433-ui/solana-1h-wave2-trader/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/452827433-ui/solana-1h-wave2-trader/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

Deterministic, causal adaptive regime and deep-ATR fair-value rebound bot built for make.fun's Solana 1H Bar Paper Sprint (Dec 25 Wave 2) bounty (`bars-replay/v1`).

## Strategy Summary
- **Deep-ATR Fair-Value Rebound Sleeve**: Holds USDC cash by default in neutral/bear markets and enters acute oversold dislocations (`>= 3.2%` and `>= 2.9 * ATR(12)` below `SMA(24)`) with intra-bar buyer absorption, scaling position size inversely to asset ATR while capping constant-product pool impact at `<= 35 bps`. Winning rebounds lock in gains with a `1.8 * ATR(12)` trailing stop armed above `+2.2%` (or `+3.8%` take-profit), bounded by a 7-bar horizon and `-6.5%` catastrophe stop.
- **Confirmed Bull-Regime Momentum Sleeve**: Engages only when `>= 72%` of active symbols trade with `EMA(6) > EMA(20)`, `close > EMA(20)`, and `>= +3.2%` broad 16h drift, allocating to the top 4 volatility-adjusted momentum leaders with `3.5 * ATR(12)` trailing stops and laggard rotation.
- **Strict Protocol & Determinism Compliance**: Pure BigInt accounting, zero clock/network/randomness reads, identical action logs across repeated runs.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
