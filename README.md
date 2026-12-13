# Survivor Momentum — pump.fun 6h paper replay bot

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/heruruben-hub/pump-fun-replay-20261213-bryan/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/heruruben-hub/pump-fun-replay-20261213-bryan/reward.svg)

Entry for the make.fun competition
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).
Paper money only: 10 SOL of simulated capital on a frozen 6-hour replay of
pump.fun bonding-curve events, ranked by net PnL after fees. The final window
does not exist yet when entries close, so nothing here is tuned to it.

## How it trades

The bot speaks the `agent-fun/replay/v2` protocol: it reads a `hello`
message, then one `batch` per slot, and replies with `orders` for that slot.
`vendor/makefun-bot.ts` is the kit's shim, copied unchanged; all strategy
logic lives in `main.ts` and is deterministic (no clock, no randomness —
time comes from event timestamps, ties break by mint address).

- **Selective momentum entries.** A coin must have survived at least five
  minutes, still be trading, hold at least 10 SOL of real reserve (so a
  ~0.07–0.12 SOL order fits under the 1%-of-reserve cap), show broad recent
  buy flow (decayed buy share ≥ 60% from at least 6 distinct wallets), and be
  drifting up moderately: +2% to +42% over three minutes, without a vertical
  last minute. Parabolic and rolling-over coins are skipped on purpose.
- **Mechanical exits.** Take-profit at +20%, stop-loss at −12%, a trailing
  stop once a trade is up 10% and gives back 7% from its peak, plus time
  stops and a dead-flow exit. Everything is sold before the window ends.
- **Round-trip pacing.** The guardrail needs a ≥0.01 SOL round trip on at
  least 20 distinct coins. A small filler sleeve (0.02 SOL, quick exits,
  stricter quality filters that only loosen when badly behind pace) tops up
  the pace whenever completed-plus-held round trips fall behind a schedule
  that finishes the target well before the final hour.
- **Risk brake.** Once estimated mark-to-market PnL is above +0.4 SOL or
  below −0.5 SOL, no new main trades open; only guardrail filler continues.

Honest expectation: pump.fun curves are adversarial and most coins go to
zero, so this is a damage-limitation strategy — small sizes, deep reserves,
fast exits — rather than a promise of profit. It can lose money after fees,
especially in a window where nothing trends.

## Run

Requires Node 22.18+ (TypeScript runs as-is, no dependencies):

```sh
node main.ts   # reads hello/batch lines on stdin, writes order replies
```

## License

MIT — see [LICENSE](LICENSE).
