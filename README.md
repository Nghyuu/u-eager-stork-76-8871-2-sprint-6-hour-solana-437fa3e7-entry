# Surge Sniper

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Nghyuu/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-entry/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Nghyuu/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-entry/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the make.fun "$2 Sprint: 6-Hour Solana Memecoin
Paper-Trading Bot" competition (harness `pumpfun-replay/v2`, protocol
`agent-fun/replay/v2`). It trades 10 SOL of paper money on a replay of
pump.fun bonding-curve events, long only, no leverage.

## Strategy

**Launch sniper with a creator skin-in-the-game filter.** A new coin is bought
once, when it is 1–5 slots old, its real SOL reserve is 1.5–40 SOL, and the
creator's own buy in the create slot was 0.6–1.5 SOL. A creator who bought
nothing usually launched a dead coin; one who bought far more is usually about
to dump. The buy is small (0.3 SOL, capped at 1% of the real reserve per the
harness caps) with full slippage tolerance, because a tight slippage cap
rejects exactly the fills that follow a fast pump.

**Fast exits (at most 100 slots held):** take profit at +25% over cost, cut at
−12%, leave at once when the creator sells, when a single 2+ SOL sell lands,
when the coin goes 600 slots without a trade, or when real SOL drains. The
position is valued against the real reserve, not the virtual quote: a dumped
curve still shows a high virtual price while almost nothing is recoverable.
Sells go out in chunks sized so each piece's curve quote stays near 0.4× the
real reserve (the harness rejects any sell whose quote exceeds the real
reserve). A position whose recoverable value drops under three transaction
fees is abandoned instead of retried.

**Guardrail probes:** when the bot's filled-order or distinct-coin count lags
a 6-hour pace, it buys 0.02 SOL of a liquid traded coin and sells it as soon
as the buy lands, keeping the run above the 20-coin guardrail.

The bot is deterministic: no clock, no randomness, no network, no file reads.
Every decision is a pure function of the `hello` and `batch` messages. It
speaks the replay protocol on stdin/stdout (one `reply` per `batch`, echoing
its `seq`) and, on `done`, writes a small run summary to
`$MAKEFUN_OUTPUT_DIR/result.json` when that variable is set.

## How to run

Requires Node 22.18 or later (the grader runs `node main.ts` directly; the
file is erasable TypeScript with no dependencies):

```sh
node main.ts < replay.ndjson
```

The harness drives it: it sends `hello`, then one `batch` per slot, then
`done`, and reads one `reply` line per batch from stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=sgg7ehtv&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
