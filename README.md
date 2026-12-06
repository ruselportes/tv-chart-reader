# TV Chart Reader

A browser extension (Brave, Chrome, Edge) for trading **crypto perpetual futures** with TradingView. It floats a small panel over your TradingView chart. The panel reads the chart's own bars, gives a **LONG** or **SHORT** signal with a stop and a target, and backtests nine setups, including five Smart Money Concepts (SMC) setups, on the chart's history with your stop, target and fees. It tells you honestly whether any setup makes money after fees. **You trade yourself at your exchange**; log each position with **+ LONG** or **+ SHORT**, and the panel tracks your P/L.

It grew out of the Android app [eo-chart-reader](https://github.com/ruselportes/eo-chart-reader) and keeps its honest approach. It needs no Pine Script, so Pine's limits don't apply.

> **Not financial advice.** Most simple setups lose money after fees: a 0.05% taker fee costs 0.1% on every round trip. This extension exists to show you, honestly, whether a setup beats that on the market you trade. It is not a signal service.

## Install (Brave)

1. Open `brave://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this `tv-chart-reader` folder.
4. Open or reload a chart at `https://www.tradingview.com/chart/`, for example `BINANCE:BTCUSDT.P` on **1m** or **5m**.

After you change the extension's files, click the reload icon on its card in `brave://extensions`, then reload the chart page.

## Using it

1. Open your perpetual on a 1- to 5-minute chart. The panel follows the chart's symbol and timeframe. To backtest on more history, scroll the chart back: TradingView loads older bars, and the panel uses them.
2. Under **Settings**, enter your real numbers:
   - position size (USDT notional);
   - stop loss and take profit, in % of entry or in price points;
   - taker fee % per side (Binance and Bybit charge about 0.05% for most users);
   - funding % per 8 h for perpetuals (default 0.01%; negative if shorts pay);
   - max hold in bars, after which a backtest trade exits at the bar's close (0 = no limit);
   - the setup for the signal, or *Best setup (auto)*.
3. **Signals** shows the signal from the last finished bar, with its stop and target, and a table of all setups: trades, win rate, **Gross** (average return per trade from the price move alone) and **Net** (after fees and funding), profit factor and verdict. Gross near zero means the setup has no edge to begin with; gross above zero but net below means costs eat the edge.
4. When you open a position at your exchange, click **+ LONG** or **+ SHORT** at the same moment. The panel uses the live price as the entry and your stop and target, then closes the position when the price reaches one of them. **Close now** closes it at the live price. **Edit** sets your exchange's real entry and exit fills.
5. **My trades** shows P/L, win rate, average per trade, profit factor, an honest verdict (needs 30+ trades), a running P/L chart, a breakdown (followed the signal, went against it, no signal; long or short; by asset), every trade, and a CSV export.

Drag the title bar to move the panel. Click **–** to shrink it to one line with the signal and the countdown to the bar close.

## Hold-out check

Trying many settings on the same history and keeping the best one mostly finds luck. The **Hold-out check** table guards against that:

- **Split.** The finished bars are cut in half by time. Each backtest trade belongs to the half where it opened.
- **Earlier net.** Each setup's average net return per trade, with the trade count, on the earlier half. Tune your stop, target and other settings looking only at this column.
- **Later net (hidden).** The same figure on the later half, which your tuning never saw. It stays hidden until you click **Show later half**. Show it once, when you are done tuning.
- **Result.**
  - *held up*: positive in both halves.
  - *faded*: positive earlier, zero or negative later. This is the usual sign of tuning to luck.
  - *no edge*: not positive even on the half you tuned on.
  - *too few trades*: fewer than 15 trades in either half.

If you go back and retune after looking at the later half, it is no longer an independent check. Scroll the chart back to load more history first: a longer history gives each half more trades.

## Basis (futures vs spot)

Under the setups table, the **Basis** box compares the chart's futures price with spot:

- **Premium.** The futures price minus spot, in % and in price.
- **Perpetuals.** The premium's average and range over the last hour, and how far today's premium is from that average, in standard deviations. A perpetual has no expiry, so funding keeps it near spot. TradingView's quotes don't include the funding rate, so the panel doesn't show it; the backtest uses the rate you set (see below).
- **Dated futures.** Set the contract's expiry date in Settings. The box then applies the cost-of-carry formula: `F = S × (1 + (r − d) × t / 365)`, with no dividend for crypto (d = 0), expiry at 08:00 UTC, and your rate *r* from Settings (default 5% a year). It shows days to expiry, the **annualized basis** `(F / S − 1) × 365 / t`, the fair value, and how far the futures price is above or below it. A futures price above fair value points to cash-and-carry: buy spot and short the futures. Below fair value points to the reverse. Both are before fees.

The spot price comes from TradingView's quotes, so **the spot symbol must be in your TradingView watchlist**. The panel uses the chart symbol without `.P` (for example `OKX:BTCUSDT.P` becomes `OKX:BTCUSDT`). To use another symbol, set it under **Settings → Spot symbol**.

## Setups

Each setup decides at the close of a finished bar. Settings are fixed on purpose: tuning them on the same history makes the backtest look better than it will trade.

| Setup | LONG when | SHORT when |
|---|---|---|
| EMA 9/21 cross | EMA 9 crosses above EMA 21 | EMA 9 crosses below EMA 21 |
| 20-bar breakout | close above the highest high of the previous 20 bars | close below the lowest low of the previous 20 bars |
| Volume breakout | a 20-bar breakout up, on volume above 1.5× the previous 20 bars' average | a 20-bar breakout down, on volume above 1.5× the previous 20 bars' average |
| RSI 14 reversal | RSI 14 crosses back up through 30 | RSI 14 crosses back down through 70 |
| SMC BOS | close above the last swing high while structure is bullish or unknown (continuation) | close below the last swing low while structure is bearish or unknown |
| SMC CHoCH | close above the last swing high while structure is bearish (reversal) | close below the last swing low while structure is bullish |
| SMC FVG retest | price dips back into the last bullish fair value gap and closes above the gap's bottom | price rises back into the last bearish fair value gap and closes below the gap's top |
| SMC liquidity sweep | the bar's low takes out the last swing low but closes back above it | the bar's high takes out the last swing high but closes back below it |
| SMC order block at POC | bias is up and a bullish block on the volume profile's busiest price fills (limit at the block's top) | bias is down and a bearish block fills (limit at the block's bottom) |

SMC definitions, kept strict so they can be tested without hindsight:

- **Swing high or low.** A bar whose high (low) beats the 3 bars on each side. It is known only 3 bars later, and the backtest only uses it from then on.
- **Fair value gap (FVG).** A three-bar imbalance: bar 3's low is above bar 1's high (bullish), or bar 3's high is below bar 1's low (bearish). A gap counts for 30 bars. The first bar that comes back into the gap uses it up, whether or not that bar gives a signal.
- **One use per level.** Each swing level is used once, by a break or a sweep. A bar that takes out both the last swing high and the last swing low gives no structure signal.
- **Trend bias.** The direction of the last structure break (BOS or CHoCH) is the bias: up gives only longs, down only shorts.
- **Range and volume profile.** The range is the last major swing high (HH) and major swing low (LL), where a major swing beats 15 bars on each side. A fixed range volume profile runs over the bars between the two swings. Each bar's volume is spread across 24 price rows over its high-low; the row with most volume is the POC (the white line). Needs volume on the chart. A new major swing makes a new range and cancels pending entries.
- **Order block.** After the range, a candle against the bias (a down candle for longs) that overlaps the POC row, followed by a bar that closes beyond it (above its high for longs), is the block.
- **Entry, stop, target.** A limit order at the block's top (bottom for shorts), valid 300 bars. It is cancelled if a bar closes through the block, or price reaches the target first. The stop is *Order block stop (price points)* from the entry (default 500; set it for your symbol, since 500 points means very different things on BTC and a cheap coin). The target is the previous HH for longs or LL for shorts. If the fill bar also touches the stop, the stop is counted.
- **Live signal.** It appears on the bar where the limit fills, so it is the fill, not an advance warning.

## How it judges

- **Backtest.** Every setup runs over all finished bars on the chart, one trade at a time.
  - **Entry** is at the signal bar's close.
  - **Exit** is at the stop or the target, whichever the bars reach first.
  - **Order inside a bar.** When one bar touches both stop and target, the order inside the bar is unknown, so the stop is counted.
  - **Gaps.** A bar that opens beyond the stop fills at its open.
  - **Fees.** The taker fee is paid on entry and exit.
  - **Funding (perpetual `.P` charts only).** The backtest charges *Funding % per 8 h* from Settings (default 0.01%, the usual base rate) at every 00:00, 08:00 and 16:00 UTC a trade is held across. A positive rate costs longs and pays shorts; a negative rate is the reverse. Your logged trades are charged the same way. TradingView doesn't provide the real funding rate, so check yours at your exchange and set it. A trade's exit time inside a bar isn't known, so stop and target exits are placed mid-bar.
- **Verdicts.**
  - Under 30 trades, a setup shows *too few trades*.
  - *Beating fees so far* needs the average net return to be above zero with p below 0.05 / 9. That bar is corrected for testing nine setups at once.
- **TAKE or SKIP.** The signal shows TAKE only when the setup's whole 95% range for the average net return is above zero. The range is wider for *Best setup*, because picking the best of nine needs a wider one. Otherwise the panel says SKIP, with the reason.
- **Break-even win rate.** With a % stop and target, the panel shows the win rate needed to break even after fees. For example, a 0.3% stop, 0.6% target and 0.05% fee need 44.4%.

## Limits

- **Desktop only.** Phone browsers, Brave on Android included, don't run extensions.
- **The backtest is simpler than real trading.** It has no slippage, no partial fills and no liquidation, and funding uses one fixed rate instead of the real one. Real results are worse.
- **Prices are TradingView's.** They can differ slightly from your exchange's fills. Use **Edit** to enter your real fills.
- **History is what the chart has loaded.** That's about 300 bars when the chart opens, and more as you scroll back. A short history gives few trades.
- **Positions close only while the chart page is open.** With the page closed, open positions stay open until you return; use **Edit** to enter the real exit.
- **Can break.** TradingView's data format isn't public. If TradingView changes it, the panel shows *No TradingView data yet* until the extension is updated.
- **Terms of service.** TradingView's terms restrict extracting data from their site. This reads data only in your own tab, for your own use. Don't share or resell it.

## Files

```
manifest.json       Extension setup (Manifest V3); runs only on tradingview.com/chart pages
hook.js             In the page: reads TradingView's data connection, forwards the chart's bars and prices
engine.js           Setups, stop/target backtest with fees, statistics (no page access; testable in Node)
content.js          The floating panel, your trade log (saved in the extension's local storage), CSV export
test/engine.test.js Engine tests:  node test/engine.test.js
test/harness.html   Panel test page with a fake chart:  node test/serve.js, then open http://localhost:8765/test/harness.html
```
