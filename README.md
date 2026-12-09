# Pump.fun 6H Paper Sprint — Launch Sniper Bot

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Riodisyaaa/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Riodisyaaa/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) (free entry, top 10 paid, $2.00 USDC pot). It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve data, ranked by net PnL in lamports. One file, no dependencies: `main.ts` speaks the `agent-fun/replay/v2` wire protocol directly on stdin/stdout and runs as `node main.ts`.

## Strategy

Launch sniper: on pump.fun almost every new curve dumps, but the few that run do so in their first seconds. So the bot sprays tiny stakes (0.10 SOL) across many fresh launches that pass a rug filter, takes profit fast, cuts losers fast, and never holds longer than 10 slots. The edge is not picking winners — it is capping the loss on the ~90% that dump while letting the few runners pay for the spray.

- **Entry.** Within 3 slots of a curve's CreateEvent, and only if the rug filter passes: real SOL reserve 1–30 SOL, the creator's own buy in the create slot at most 2.5 SOL, 1–3 distinct non-creator buyers so far, the creator has not sold, and other wallets have not sold more than they bought. One entry per coin, ever; no pyramiding.
- **Sizing.** 0.10 SOL per coin, always inside the 1%-of-real-reserve per-reply size cap. Total exposure capped at 3 SOL, and 0.05 SOL of cash is always reserved so exit orders can pay their tx fees.
- **Exits.** Every position is sold whole on the first of: +15% take profit vs cost, −12% stop loss vs cost, a trailing stop (arms at +12%, exits on an 8% fall from the peak value), a 10-slot hold limit, or the creator selling while held. A completed curve is closed by the replay itself.
- **Guardrails.** Max 5 open positions, no shorts, no leverage. If fewer than 20 distinct coins have been traded after 20 minutes of block time, tiny 0.02 SOL probe round trips on the most liquid curves top the count up. Every round trip is ≥ 0.01 SOL by construction.
- **Determinism.** A pure function of the batches the harness sends: no clock, no randomness, no environment reads, no network. Maps are iterated in insertion order only, so the two graded executions produce byte-identical action logs.

## Fees

Every trade pays ~1.25% curve fees (95 bps protocol + 30 bps creator fallback) plus 105,000 lamports of tx fees per order, so a round trip costs roughly 3% of stake. The short holds and small stakes keep that friction from compounding across many trades.

## Grade status — measured on dev (kit grade-local, process driver)

| Metric | Value |
|---|---|
| Net PnL | **−0.458 SOL** (−4.58%) |
| 90% interval | −0.665 … −0.239 SOL |
| Win rate | 13.2% (311 round trips) |
| Fills / distinct coins | 620 / 248 |
| Max drawdown | 4.8% |
| Fees | 0.245 SOL curve + 0.067 SOL tx |
| Net PnL at 2x fees | −0.762 SOL |
| Top-3 coins | 35% of the gains; without them −0.56 SOL |
| Guardrails | Met (248 coins ≥ 0.01 SOL round trips, drawdown ok) |

Development history: the first build was a momentum bot at −1.626 SOL. Rebuilding as a launch sniper improved it to −0.709 SOL, then tightening the exits (take profit +15%, stop −12%, 10-slot hold, entries within 3 slots) improved it to **−0.458 SOL** — better than the kit's own house sniper pilot (−0.489 SOL on the same window). Loosening the rug filter again made it worse (−0.860 SOL), so the tight filter stayed. Raising the minimum real reserve from 0.3 to 1 SOL changed nothing (identical score), so the 1 SOL floor is kept.

## Caveats

- The bot still loses on dev: the dev window is one small 24-hour frozen sample (1/16 of mints), and the final grade runs on 6 hours of live data that does not exist yet. A prize needs net PnL above 0 SOL on that final window, so this entry is a long shot — but it is the best-scoring variant found in four grade-local iterations, with the smallest drawdown of any variant tried, and its PnL is spread across many coins rather than riding on one runner.
- The entry signal may fire rarely if the final window's coins behave differently from the dev sample; the probe backstop only protects the 20-coin guardrail, it does not manufacture edge.
- House pilots in the kit (momentum / reversion / sniper) were read for reference; this bot's code and parameters are written fresh and differ from all three.

## Files

- `main.ts` — the bot (standard library only, no network).
- `README.md` — this file.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the payout wallet.
