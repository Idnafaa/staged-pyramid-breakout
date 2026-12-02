# staged-pyramid-breakout

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Idnafaa/staged-pyramid-breakout/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Idnafaa/staged-pyramid-breakout/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Staged Breakout Pyramid: a long-only Donchian breakout bot for the four tokenized stocks NVDAx, QQQx, SPYx and TSLAx. A close above the prior 110-bar high opens a position in two stages (55% at once, the rest a bar later if the level holds); fresh 45-bar highs add tranches up to a 48%-of-equity cap per name and three names at once. A third of a position is banked at +2.8% over cost, a 1.0% trailing stop ends a ride that turns, and an account profit lock plus a 3.5% drawdown brake flatten everything when equity gives back too much. Deterministic: no clock, no randomness, no network.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout: it reads one JSON line per minute (hello, then a batch of 1-minute bars with fills and the account) and answers each batch with its orders.

---

<sub>Entered on [make.fun](https://make.fun/?ref=01tnmm85&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
