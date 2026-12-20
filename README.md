# solana-hourly-rotation

Hourly Solana paper-trading bot for make.fun's bars-replay harness.
Cross-sectional 12-hour momentum across the seven-asset universe, penalised by
realised volatility, with a 12-bar EMA trend filter: only symbols with a positive
score above their EMA are held. Holds the top 3 symbols, or top 4 when market
breadth is strong; rebalances every 12 bars; a 7% trailing stop exits positions
between rebalances. Long only, no leverage, at most 25% of equity per symbol.

Entry for the make.fun bounty "Hourly Solana Trading Bot Sprint".
`vendor/makefun-bars.ts` is the harness SDK shim from the competition kit.
