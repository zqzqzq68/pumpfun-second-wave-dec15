# pumpfun-second-wave

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zqzqzq68/pumpfun-second-wave-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zqzqzq68/pumpfun-second-wave-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the pump.fun replay harness. It buys the
"second wave" of a launch — many distinct buyers, buy volume dominating sell
volume over about ninety seconds, a moderate (not parabolic) price rise, no
creator selling into the wave — in small size, adds only to positions that are
already working, and exits on a stop loss, a trailing giveback, sell pressure,
a dead tape, or a maximum hold. If it falls behind the pace needed for the
twenty-coin guardrail, the entry filter loosens in steps with smaller size and
tighter stops. No clock, environment, or randomness is read; all timing comes
from event timestamps in the replay itself.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bot.ts`. Grade it locally with the
competition kit's `grade-local` command.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
