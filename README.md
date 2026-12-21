# Pump.fun 6H Paper Sprint — broad-inflow momentum bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/adithyafarhan182-bot/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a-repo/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/adithyafarhan182-bot/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a-repo/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
— paper money only, no real funds, no wallet, no coin launches.
New to make.fun? [Sign up with my referral](https://make.fun/r/mgwpv082).

## Strategy

Most bonding curves die quietly, and the few that complete do it in minutes
on a burst of many distinct buyers. So this bot never snipes a fresh mint and
never averages down. It watches the tape and only buys a coin that already
has real SOL in the curve (1.5–20 SOL reserve) **and** a fresh, broad-based
net inflow: at least 1.5 SOL net buy volume in 60 seconds, buys at least 75%
of flow, at least 10 unique buyers, no single wallet over 35% of buy volume,
the creator not dumping into the bid, price rising over the last minute but
not already parabolic. Size is a small fixed slice (up to 0.20 SOL), always
capped by the harness's 1%-of-reserve order cap. One entry per mint, ever.

Exits are discipline, not hope: hard stop at −8% of all-in entry cost, sell
half at +22%, trailing stop at 90% of the peak once up +10%, flow-reversal
and reserve-drain exits, and time stops (150 s soft, 540 s hard) because a
burst that has not paid within minutes is over. A portfolio equity floor
stops new entries after a bad run.

The guardrail needs round trips of at least 0.01 SOL on at least 20 coins
inside a 6-hour final window. The bot tracks its distinct-coin pace against
that schedule: gates relax as it falls behind, and if it is badly behind it
takes small (0.018 SOL) "pace filler" trades on a weaker but still
crowd-backed signal — never using the last position slots, so a strong
signal a minute later still gets in. Missing the 20-coin bar ranks below
every compliant entry, so cheap compliance beats a pristine non-compliant
score.

Everything is deterministic: decisions come only from the batch stream
(event timestamps included) — no clock, no randomness, no network, no
environment reads. `vendor/makefun-bot.ts` is the kit's unmodified SDK shim;
`main.ts` is the strategy.

## Local grade (honest numbers)

Dev window, `grade-local --driver process` (Docker unavailable on the build
machine; the server grades in its Docker sandbox):

- **Net PnL +0.041 SOL** on 10 SOL paper capital (return +0.41%), versus
  0 SOL for holding cash and −0.019 SOL for the equal-weight baseline.
- 38 coins round-tripped (guardrail: 20), win rate 31.6%, max drawdown 1.5%.
- Fees were 0.057 SOL curve + 0.009 SOL tx; at 2× fees net PnL would be
  −0.025 SOL, and without its 3 best coins the dev score is −0.14 SOL.
  The 90% interval (−0.171 … +0.285 SOL) crosses zero: this is a small,
  variance-heavy edge on one dev window, not proof of profit on the final
  6-hour window. An earlier, looser version of this strategy lost
  −0.95 SOL on the same window; the strict inflow gates and fast exits are
  what changed the sign.

## License

MIT — see [LICENSE](LICENSE).
