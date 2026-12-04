# BTC Ledger bot — how it decides

## The game, in one paragraph

The bot starts with 1 BTC and reads one 15-minute candle per line for ETH,
SOL and RAY, each price quoted in BTC. It answers every line with `hold`, or
`buy` / `sell` a whole percent (20–100) of its total holdings. A trade fills
at the next candle's open with a 0.3% fee; at the end every position is sold
at its latest close. The score is the final BTC times one minus the worst
drawdown of the equity curve, and an entry with no filled trade of its own
takes no prize at all. So the two things that matter are: trade at least
once, and never give back more than you make.

## The strategy

Slow trend with a wide band, per asset, and BTC the rest of the time:

- Keep the simple moving average of the last 96 closes (24 hours) of each
  asset, in exact integer arithmetic.
- If the bot holds none of an asset and its close is more than 1% **above**
  its average, buy 50% of total holdings in that asset.
- If the bot holds an asset and its close falls more than 1% **below** its
  average, sell the whole position.
- Otherwise hold — staying in BTC is a valid position.
- Safety net: if no trade has filled by step 240 (of 288), buy 20% of the
  asset whose close sits highest above its own average. The bar is one
  filled trade; a flat final window must not end with zero trades. The net
  never fired on the practice window.

The bot never sees its balance, so it keeps an exact shadow ledger: BTC
balance, units held per asset, and orders waiting to fill, all in BigInt,
recomputed from the same fills the replay applies. That makes every size it
asks for exact — a buy of 50% spends exactly half of total holdings, and it
never asks for BTC that is already committed to a waiting buy.

## Why the band is the whole strategy

At 0.3% a trade each way, a bot that flips on every wiggle pays the fee
twice per round trip and bleeds. The kit's 1-candle momentum baseline trades
440 times on the practice window and scores 0.62 — it ends the window with
0.79 BTC after fees. The 1% band means the bot only moves when the price has
really left its average behind, so it trades 4 times and keeps almost all of
its gain. The 96-candle average (a full day) is slow on purpose: at 15-minute
scale the data is mostly noise — 15-minute log returns have a standard
deviation of 0.3–0.5% per asset and slightly negative lag-1 autocorrelation
for ETH and SOL — so anything faster than a day is chasing wiggles.

## Measured on the practice window (2026-12-01 to 2026-12-04, 288 steps)

Replayed with the harness's own ledger arithmetic (exact BigInt, 0.3% fee,
fills at the next open). Score is in BTC; F is the final balance; D is the
worst drawdown.

| entry | full window score | F | D | trades | Dec 1–2 | Dec 3–4 |
|---|---|---|---|---|---|---|
| this bot (SMA96, buy 50%, band 1%) | **1.042514** | 1.064733 | 2.09% | 4 | 0.991016 | 1.031572 |
| momentum baseline (kit) | 0.620892 | 0.787967 | 21.20% | 440 | 0.757463 | 0.816144 |
| hold (never trades) | 1.000000 | 1.000000 | 0% | 0 | 1.000000 | 1.000000 |
| buy-and-hold, 3 assets equally | 1.055240 | 1.082 | 2.45% | 3 | 0.975 | 1.054 |
| buy-and-hold, ETH only | 1.069 | 1.089 | 1.81% | 1 | 0.979 | 1.068 |

The practice window was a rally in disguise: ETH +9.51%, SOL +7.08%,
RAY +9.86% in BTC terms, almost all of it on Dec 3–4. Dec 1–2 was flat
(ETH +0.06%, SOL −0.89%, RAY +0.39%).

## Split validation — is the edge real, or tuned to one window?

The parameters were swept on the full window and on each half separately
(SMA 72/96/120/144 × band 100/150/200bp × buy 35/50/65%, plus EMA 24/48).
The whole family lands in a tight band — full-window scores 1.02–1.05,
Dec 1–2 scores 0.98–1.00, Dec 3–4 scores 0.99–1.06 — so SMA96 / buy 50% /
band 1% is a plateau, not a tuned spike. The bot beats the momentum
baseline by a wide margin on the full window (+0.42) **and on both halves**
(+0.23 on Dec 1–2, +0.22 on Dec 3–4). That margin is the real finding: slow
trend with a wide band avoids the worst of flat and down markets while
capturing most of a rally.

## The honest comparison

No timing strategy tested beats buy-and-hold on both halves. Buy-and-hold
scores higher on the full window (1.055 for three assets, 1.069 for ETH
alone) because the practice window rallied — but it is a pure directional
bet with no risk control: on the flat half it scores 0.975–0.979, and in a
down final window it would ride the fall all the way down. This bot never
scored below 0.99 on either half, and its worst drawdown (2.09%) is a fifth
of what the rally alone would have cost a careless holder in a bad week.
The final window is a different three days from the practice window, and
nothing here guarantees it rallies. What the evidence supports is narrower:
this bot is a robust way to hold a trend when there is one and sit in BTC
when there is not, and it beats the shipped baseline by a large, split-
validated margin. It is submitted on that basis, not on a promise of first
place.

## Determinism

No clock, no randomness, no network, no floats for money. Two runs on the
same candles give byte-identical decisions (verified on the practice
window). Runtime on the full 864-line window is under 0.3 seconds, far
inside the 300-second budget.
