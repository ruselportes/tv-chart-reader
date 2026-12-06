// Pure logic, no page access: setups on the chart's bars, a stop/target backtest with fees, and trade statistics
// for crypto perpetual futures. Loads in the extension and in Node (for tests).
(function (root) {
  'use strict';

  const SETUPS = [
    { id: 'ema', label: 'EMA 9/21 cross' },
    { id: 'breakout', label: '20-bar breakout' },
    { id: 'volbreak', label: 'Volume breakout' },
    { id: 'rsi', label: 'RSI 14 reversal' },
    { id: 'smc_bos', label: 'SMC BOS' },
    { id: 'smc_choch', label: 'SMC CHoCH' },
    { id: 'smc_fvg', label: 'SMC FVG retest' },
    { id: 'smc_sweep', label: 'SMC liquidity sweep' },
    { id: 'smc_ob', label: 'SMC order block at POC' },
  ];
  const MIN_TRADES = 30;
  // All setups are tested at once, so "beating fees" needs p below 0.05 / (number of setups).
  const ALPHA = 0.05 / SETUPS.length;
  const VOL_MULT = 1.5; // volume breakout: the breakout bar's volume must exceed 1.5x its 20-bar average

  // ---------- indicators ----------

  function ema(xs, n) {
    const out = new Array(xs.length).fill(null);
    if (xs.length < n) return out;
    let s = 0;
    for (let i = 0; i < n; i++) s += xs[i];
    out[n - 1] = s / n;
    const k = 2 / (n + 1);
    for (let i = n; i < xs.length; i++) out[i] = xs[i] * k + out[i - 1] * (1 - k);
    return out;
  }

  /** Wilder's RSI. */
  function rsi(xs, n) {
    const out = new Array(xs.length).fill(null);
    if (xs.length <= n) return out;
    let up = 0, dn = 0;
    for (let i = 1; i <= n; i++) {
      const d = xs[i] - xs[i - 1];
      if (d > 0) up += d; else dn -= d;
    }
    up /= n; dn /= n;
    out[n] = dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
    for (let i = n + 1; i < xs.length; i++) {
      const d = xs[i] - xs[i - 1];
      up = (up * (n - 1) + Math.max(d, 0)) / n;
      dn = (dn * (n - 1) + Math.max(-d, 0)) / n;
      out[i] = dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
    }
    return out;
  }

  const SWING = 3;    // a swing high/low needs 3 lower highs (higher lows) on each side; confirmed 3 bars later
  const FVG_LIFE = 30; // a fair value gap not revisited within 30 bars is dropped
const OB_LIFE = 300;  // a pending order block entry is cancelled after 300 bars
  const MAJOR = 15;     // the profile range runs between major swings: 15 lower highs (higher lows) each side
  const VP_ROWS = 24;   // rows of the volume profile

  /**
   * Fixed range volume profile between the last confirmed major swing high (HH) and swing low (LL). The range
   * covers the bars from the earlier of the two swings to the later one. Each bar's volume is spread over
   * VP_ROWS price rows across its high-low; the busiest row is the POC. Returns { hh, ll, end, pLo, pHi }
   * or null (no swings yet, flat range, or no volume data on the chart).
   */
  function profileRange(bars, hi, lo) {
    if (!hi || !lo || !(hi.price > lo.price)) return null;
    const from = Math.min(hi.idx, lo.idx), end = Math.max(hi.idx, lo.idx);
    const rh = (hi.price - lo.price) / VP_ROWS, rows = new Array(VP_ROWS).fill(0);
    for (let k = from; k <= end; k++) {
      const b = bars[k];
      if (!(b.v > 0)) return null;
      const span = b.h - b.l;
      for (let r = 0; r < VP_ROWS; r++) {
        const rl = lo.price + r * rh, rt = rl + rh;
        const ov = span > 0 ? Math.min(rt, b.h) - Math.max(rl, b.l) : (b.l >= rl && b.l < rt ? 1 : 0);
        if (ov > 0) rows[r] += span > 0 ? (b.v * ov) / span : b.v;
      }
    }
    let best = 0;
    for (let r = 1; r < VP_ROWS; r++) if (rows[r] > rows[best]) best = r;
    return { hh: hi.price, ll: lo.price, end, pLo: lo.price + best * rh, pHi: lo.price + (best + 1) * rh };
  }

  /**
   * Smart Money Concepts, in one forward pass that only uses bars up to each index (no look-ahead):
   *  - swing highs/lows: fractal pivots, known only once SWING bars have formed after them;
   *  - BOS: a close beyond the last swing in the direction of the current structure (continuation);
   *  - CHoCH: a close beyond the last swing against the current structure (reversal);
   *  - liquidity sweep: a wick beyond the last swing that closes back inside it;
   *  - FVG retest: price comes back into the last fair value gap (3-bar imbalance) and closes on its far side.
   *  - order block entry: structure bias (last break) picks the side; a block on the POC of the fixed range
   *    volume profile between the last major swing high and low (see profileRange); obFill marks the bar where its limit fills.
   * Each swing level is used once (by a break or a sweep). Returns arrays of 'L' / 'S' / null.
   */
  function smc(bars) {
    const n = bars.length;
    const bos = new Array(n).fill(null), choch = new Array(n).fill(null);
    const sweep = new Array(n).fill(null), fvg = new Array(n).fill(null);
    const obFill = new Array(n).fill(null); // { side, entry, target }: a pending order block entry filled on this bar
    let pending = [];                       // { side, lo, hi, entry, target, born }
    let majHi = null, majLo = null;
    let rng = null;                         // the current volume profile range, see profileRange
    let hi = null, lo = null; // { price, used }
    let trend = 0;            // 1 = bullish structure, -1 = bearish, 0 = unknown
    let bullGap = null, bearGap = null; // { top, bottom, born }
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      // Swing confirmed now: the pivot SWING bars back.
      const p = i - SWING;
      if (p >= SWING) {
        let isHi = true, isLo = true;
        for (let k = p - SWING; k <= p + SWING; k++) {
          if (k === p) continue;
          if (k < p ? bars[k].h >= bars[p].h : bars[k].h > bars[p].h) isHi = false;
          if (k < p ? bars[k].l <= bars[p].l : bars[k].l < bars[p].l) isLo = false;
        }
        if (isHi) hi = { price: bars[p].h, used: false, idx: p };
        if (isLo) lo = { price: bars[p].l, used: false, idx: p };
      }
      // Major swings (MAJOR bars each side) set the profile range; a new major swing makes a new range.
      const q = i - MAJOR;
      if (q >= MAJOR) {
        let mh = true, ml = true;
        for (let k = q - MAJOR; k <= q + MAJOR; k++) {
          if (k === q) continue;
          if (k < q ? bars[k].h >= bars[q].h : bars[k].h > bars[q].h) mh = false;
          if (k < q ? bars[k].l <= bars[q].l : bars[k].l < bars[q].l) ml = false;
        }
        if (mh) majHi = { price: bars[q].h, idx: q };
        if (ml) majLo = { price: bars[q].l, idx: q };
        if (mh || ml) { rng = profileRange(bars, majHi, majLo); pending = []; }
      }
      // Fair value gap retest (gaps from earlier bars only).
      if (bullGap && i - bullGap.born > FVG_LIFE) bullGap = null;
      if (bearGap && i - bearGap.born > FVG_LIFE) bearGap = null;
      if (bullGap && b.l <= bullGap.top) {
        if (b.c >= bullGap.bottom) fvg[i] = 'L';
        bullGap = null; // revisited: used, or filled through
      }
      if (bearGap && b.h >= bearGap.bottom) {
        if (b.c <= bearGap.top) fvg[i] = fvg[i] ? null : 'S'; // both at once: no signal
        bearGap = null;
      }
      if (i >= 2) {
        if (b.l > bars[i - 2].h) bullGap = { top: b.l, bottom: bars[i - 2].h, born: i };
        if (b.h < bars[i - 2].l) bearGap = { top: bars[i - 2].l, bottom: b.h, born: i };
      }
      // Pending order block entries: a limit at the block's near edge fills when price trades back to it.
      {
        const fl = pending.filter((z) => z.side === 'L' && b.l <= z.entry);
        const fs = pending.filter((z) => z.side === 'S' && b.h >= z.entry);
        if (fl.length && !fs.length) obFill[i] = { side: 'L', entry: fl[fl.length - 1].entry, target: fl[fl.length - 1].target };
        else if (fs.length && !fl.length) obFill[i] = { side: 'S', entry: fs[fs.length - 1].entry, target: fs[fs.length - 1].target };
        // Filled blocks are used. Others die when too old, when price already reached the target, or when a bar closes through the block.
        pending = pending.filter((z) => !fl.includes(z) && !fs.includes(z) && i - z.born <= OB_LIFE
          && (z.side === 'L' ? b.h < z.target && b.c >= z.lo : b.l > z.target && b.c <= z.hi));
      }
      // New order block: the last candle against the bias (a down candle for longs) before a bar that closes
      // beyond it, after the profile range ended, overlapping the POC row. Structure bias decides the side.
      if (rng && i >= 1 && trend !== 0) {
        const k = bars[i - 1], long = trend > 0;
        const side = long ? 'L' : 'S';
        if (i - 1 > rng.end && !pending.some((z) => z.side === side)
          && (long ? k.c < k.o && b.c > k.h : k.c > k.o && b.c < k.l)
          && k.h >= rng.pLo && k.l <= rng.pHi
          && (long ? rng.hh > k.h : rng.ll < k.l)) {
          pending.push({ side, lo: k.l, hi: k.h, entry: long ? k.h : k.l, target: long ? rng.hh : rng.ll, born: i });
        }
      }
      // Structure breaks and sweeps of the last swing levels.
      if (hi && !hi.used && lo && !lo.used && b.h > hi.price && b.l < lo.price) {
        hi.used = lo.used = true; // one bar took out both sides: no structure signal from it
        continue;
      }
      if (hi && !hi.used) {
        if (b.c > hi.price) {
          hi.used = true;
          if (trend < 0) choch[i] = 'L'; else bos[i] = 'L';
          trend = 1;
        } else if (b.h > hi.price) {
          hi.used = true;
          sweep[i] = 'S';
        }
      }
      if (lo && !lo.used) {
        if (b.c < lo.price) {
          lo.used = true;
          if (trend > 0) choch[i] = 'S'; else bos[i] = 'S';
          trend = -1;
        } else if (b.l < lo.price) {
          lo.used = true;
          sweep[i] = sweep[i] ? null : 'L'; // swept both sides in one bar: no signal
        }
      }
    }
    return { bos, choch, sweep, fvg, obFill };
  }

  function indicators(bars) {
    const closes = bars.map((b) => b.c);
    return { ema9: ema(closes, 9), ema21: ema(closes, 21), rsi14: rsi(closes, 14), smc: smc(bars) };
  }

  /** 'L' (long) / 'S' (short) for an entry at the close of bar i, or null. Uses bars up to i only. */
  function signal(id, bars, ind, i) {
    const b = bars[i];
    if (!b) return null;
    switch (id) {
      case 'ema': {
        const f0 = ind.ema9[i - 1], s0 = ind.ema21[i - 1], f1 = ind.ema9[i], s1 = ind.ema21[i];
        if (f0 == null || s0 == null) return null;
        if (f0 <= s0 && f1 > s1) return 'L';
        if (f0 >= s0 && f1 < s1) return 'S';
        return null;
      }
      case 'breakout': {
        const n = 20;
        if (i < n) return null;
        let hh = -Infinity, ll = Infinity;
        for (let j = i - n; j < i; j++) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); }
        return b.c > hh ? 'L' : b.c < ll ? 'S' : null;
      }
      case 'volbreak': {
        const n = 20;
        if (i < n || !(b.v > 0)) return null;
        let hh = -Infinity, ll = Infinity, vol = 0;
        for (let j = i - n; j < i; j++) {
          hh = Math.max(hh, bars[j].h);
          ll = Math.min(ll, bars[j].l);
          if (!(bars[j].v >= 0)) return null; // no volume data on this chart
          vol += bars[j].v;
        }
        if (!(b.v > VOL_MULT * (vol / n))) return null;
        return b.c > hh ? 'L' : b.c < ll ? 'S' : null;
      }
      case 'smc_bos': return ind.smc.bos[i];
      case 'smc_choch': return ind.smc.choch[i];
      case 'smc_fvg': return ind.smc.fvg[i];
      case 'smc_sweep': return ind.smc.sweep[i];
      case 'smc_ob': return ind.smc.obFill[i] ? ind.smc.obFill[i].side : null;
      case 'rsi': {
        const r0 = ind.rsi14[i - 1], r1 = ind.rsi14[i];
        if (r0 == null) return null;
        if (r0 < 30 && r1 >= 30) return 'L';
        if (r0 > 70 && r1 <= 70) return 'S';
        return null;
      }
    }
    return null;
  }

  // ---------- trades ----------

  /** Stop and target prices for an entry. cfg: { unit: '%' | 'pts', stop, target } (0 = none). */
  function levels(entry, side, cfg) {
    if (cfg.fixed) return { stop: cfg.fixed.stop, target: cfg.fixed.target };
    const dist = (x) => (!(x > 0) ? null : cfg.unit === 'pts' ? x : (entry * x) / 100);
    const sd = dist(cfg.stop), td = dist(cfg.target);
    const dir = side === 'L' ? 1 : -1;
    return { stop: sd == null ? null : entry - dir * sd, target: td == null ? null : entry + dir * td };
  }

  const FUNDING_MS = 8 * 3600000; // perpetual funding settles every 8 h: 00:00, 08:00, 16:00 UTC (OKX, Binance)

  /** Funding settlements a position open from `fromMs` to `toMs` pays or receives. */
  function fundingPeriods(fromMs, toMs) {
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
    return Math.max(0, Math.floor(toMs / FUNDING_MS) - Math.floor(fromMs / FUNDING_MS));
  }

  /**
   * Net return of a trade as a fraction of position size, after taker fees on entry and exit and funding.
   * fundingPct is the rate per 8 h: when positive, longs pay it and shorts receive it (negative: the reverse).
   * Funding is charged on the entry notional, once per settlement the position was open across.
   */
  function netReturn(side, entry, exit, feePct, fundingPct = 0, periods = 0) {
    const dir = side === 'L' ? 1 : -1;
    return (dir * (exit - entry)) / entry - (feePct / 100) * (1 + exit / entry) - (dir * (fundingPct / 100) * periods);
  }

  /**
   * Entry, stop and target for a signal. The order block setup enters at its limit price (the block's top),
   * stops cfg.obStop price points away and targets the previous HH / LL; every other setup enters at the
   * bar's close with the % / points stop and target.
   */
  function levelsFor(id, bars, ind, i, side, cfg) {
    if (id === 'smc_ob') {
      const f = ind.smc.obFill[i];
      if (!f || !(cfg.obStop > 0)) return null;
      const dir = side === 'L' ? 1 : -1;
      if (!(dir * (f.target - f.entry) > 0)) return null;
      return { entry: f.entry, stop: f.entry - dir * cfg.obStop, target: f.target };
    }
    return levels(bars[i].c, side, cfg);
  }

  /**
   * Follows a trade entered at the close of bar i through later bars. When one bar touches both stop and
   * target, the order inside the bar is unknown, so the stop is assumed (the honest, pessimistic choice).
   * A bar that opens beyond the stop fills at its open. After maxHold bars the trade exits at that bar's close.
   * Returns { j, exit, reason } or null if still open.
   */
  function simulate(bars, i, side, cfg) {
    const entry = cfg.fixed && cfg.fixed.entry != null ? cfg.fixed.entry : bars[i].c;
    const { stop, target } = levels(entry, side, cfg);
    const long = side === 'L';
    // A limit fill inside bar i: the stop on that same bar counts (order inside the bar is unknown), the target does not.
    if (cfg.fixed && cfg.fixed.entry != null && stop != null && (long ? bars[i].l <= stop : bars[i].h >= stop)) return { j: i, exit: stop, reason: 'stop' };
    for (let j = i + 1; j < bars.length; j++) {
      const b = bars[j];
      if (stop != null) {
        if (long ? b.o <= stop : b.o >= stop) return { j, exit: b.o, reason: 'stop' };
        if (long ? b.l <= stop : b.h >= stop) return { j, exit: stop, reason: 'stop' };
      }
      if (target != null && (long ? b.h >= target : b.l <= target)) return { j, exit: target, reason: 'target' };
      if (cfg.maxHold > 0 && j - i >= cfg.maxHold) return { j, exit: b.c, reason: 'time' };
    }
    return null;
  }

  /**
   * Backtests every setup over the finished bars: one trade at a time per setup, entered at a signal bar's
   * close. Returns per setup { trades: [{ i, j, side, entry, exit, reason, ret }], open, call }.
   */
  function backtest(bars, cfg) {
    const ind = indicators(bars);
    const out = {};
    for (const s of SETUPS) {
      const trades = [];
      let open = null;
      let i = 0;
      while (i < bars.length) {
        const side = signal(s.id, bars, ind, i);
        const lv = side ? levelsFor(s.id, bars, ind, i, side, cfg) : null;
        if (!lv) { i++; continue; }
        const r = simulate(bars, i, side, { ...cfg, fixed: lv });
        if (!r) {
          open = { i, side, ...lv, entry: lv.entry != null ? lv.entry : bars[i].c };
          break;
        }
        // Bar times are bar opens (s). Entry is at bar i's close; a stop or target exit is placed mid-bar j,
        // a time exit at bar j's close.
        const entry = lv.entry != null ? lv.entry : bars[i].c;
        const barSec = cfg.barSec || 60;
        const inMs = (bars[i].t + barSec) * 1000;
        const outMs = (bars[r.j].t + (r.reason === 'time' ? barSec : barSec / 2)) * 1000;
        const periods = cfg.fundingPct ? fundingPeriods(inMs, outMs) : 0;
        const dir = side === 'L' ? 1 : -1;
        trades.push({ i, j: r.j, side, entry: entry, exit: r.exit, reason: r.reason, periods,
          gross: (dir * (r.exit - entry)) / entry, // price move only, before fees and funding
          ret: netReturn(side, entry, r.exit, cfg.feePct, cfg.fundingPct || 0, periods) });
        i = Math.max(r.j, i + 1); // the next trade can start at the close of the exit bar
      }
      const gross = trades.length ? trades.reduce((a, t) => a + t.gross, 0) / trades.length : null;
      out[s.id] = {
        trades, open, call: bars.length ? signal(s.id, bars, ind, bars.length - 1) : null,
        callLevels: bars.length && signal(s.id, bars, ind, bars.length - 1)
          ? levelsFor(s.id, bars, ind, bars.length - 1, signal(s.id, bars, ind, bars.length - 1), cfg) : null,
        stats: stats(trades.map((t) => t.ret)), gross, halves: halves(trades, bars.length),
      };
    }
    return out;
  }

  // ---------- hold-out check ----------

  const MIN_HALF = 15; // trades needed in each half before the check says anything

  /**
   * Splits a setup's trades at the middle bar: trades opened in the earlier half are where you tune settings,
   * trades opened in the later half are the check. Returns { split, early, late, verdict }.
   */
  function halves(trades, nBars) {
    const split = Math.floor(nBars / 2);
    const early = stats(trades.filter((t) => t.i < split).map((t) => t.ret));
    const late = stats(trades.filter((t) => t.i >= split).map((t) => t.ret));
    let verdict;
    if (early.n < MIN_HALF || late.n < MIN_HALF) verdict = 'too few trades';
    else if (!(early.mean > 0)) verdict = 'no edge';
    else verdict = late.mean > 0 ? 'held up' : 'faded';
    return { split, early, late, verdict };
  }

  // ---------- statistics ----------

  /** Standard normal upper tail, P(Z > z). */
  function upperTail(z) {
    const t = 1 / (1 + 0.2316419 * Math.abs(z));
    const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
    const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    return z >= 0 ? p : 1 - p;
  }

  /** z with P(Z > z) = p, by bisection. */
  function zFor(p) {
    let lo = 0, hi = 10;
    for (let k = 0; k < 100; k++) {
      const mid = (lo + hi) / 2;
      if (upperTail(mid) > p) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }
  const Z_ONE = 1.96; // 95% range for one setup fixed in advance
  const Z_BEST = zFor(0.025 / SETUPS.length); // 95% range split across all setups, for picking the best

  /** Mean, spread and a one-sided test that the true mean is above 0 (normal approximation, fine from 30 up). */
  function stats(xs) {
    const n = xs.length;
    let sum = 0, wins = 0, gain = 0, loss = 0;
    for (const x of xs) {
      sum += x;
      if (x > 0) { wins++; gain += x; } else loss -= x;
    }
    const mean = n ? sum / n : null;
    let sd = null, se = null, p = 1;
    if (n > 1) {
      let v = 0;
      for (const x of xs) v += (x - mean) * (x - mean);
      sd = Math.sqrt(v / (n - 1));
      se = sd / Math.sqrt(n);
      p = se > 0 ? upperTail(mean / se) : mean > 0 ? 0 : 1;
    }
    return { n, wins, winRate: n ? wins / n : null, mean, sd, se, total: sum, profitFactor: loss > 0 ? gain / loss : gain > 0 ? Infinity : null, p };
  }

  function range(st, z) {
    if (st.n < 2 || st.se == null) return [null, null];
    return [st.mean - z * st.se, st.mean + z * st.se];
  }

  function verdict(st) {
    if (st.n < MIN_TRADES) return 'too few trades';
    if (st.p < ALPHA) return 'beating fees so far';
    return st.mean > 0 ? 'positive, could be luck' : 'losing money';
  }

  /**
   * The signal to show: among setups with a signal on the last finished bar, the one whose measured record is
   * most convincing (highest lower bound of its average net return). TAKE only with 30+ trades and the whole
   * range above zero; otherwise SKIP.
   */
  function bestSignal(bt, only) {
    const z = only ? Z_ONE : Z_BEST;
    let best = null;
    for (const s of SETUPS) {
      if (only && s.id !== only) continue;
      const r = bt[s.id];
      if (!r || !r.call) continue;
      const st = r.stats;
      const [low, high] = range(st, z);
      let decision = 'SKIP', reason;
      if (st.n < MIN_TRADES) reason = `only ${st.n} past trades`;
      else if (low > 0) { decision = 'TAKE'; reason = 'whole range above zero after fees'; }
      else if (high < 0) reason = 'losing on this chart';
      else reason = 'not proven';
      const sig = { setup: s.id, side: r.call, n: st.n, mean: st.mean, low, high, decision, reason, levels: r.callLevels };
      if (!best || (low == null ? -Infinity : low) > (best.low == null ? -Infinity : best.low)) best = sig;
    }
    return best;
  }

  /** Win rate needed to break even with fixed % stop and target and the fees (time exits ignored). */
  function breakEvenWinRate(cfg) {
    if (cfg.unit !== '%' || !(cfg.stop > 0) || !(cfg.target > 0)) return null;
    const fees = 2 * cfg.feePct;
    return (cfg.stop + fees) / (cfg.stop + cfg.target);
  }

  // ---------- your own trades ----------

  /** P/L in quote currency (e.g. USDT) for a position of `size` notional; funding up to its close (or `now`). */
  function tradePnl(t, now) {
    if (t.exit == null || t.entry == null) return null;
    const periods = t.fundingPct ? fundingPeriods(t.openedAt, t.closedAt || now || Date.now()) : 0;
    return t.size * netReturn(t.side, t.entry, t.exit, t.feePct, t.fundingPct || 0, periods);
  }

  function closeTrade(t, exit, reason, at) {
    t.exit = exit;
    t.reason = reason;
    t.closedAt = at;
    t.status = 'closed';
    t.pnl = tradePnl(t);
  }

  function summarize(trades) {
    const done = trades.filter((t) => t.status === 'closed' && t.pnl != null);
    const st = stats(done.map((t) => t.pnl));
    let verdictKey = 'none';
    if (st.n > 0) verdictKey = st.n < MIN_TRADES ? 'too-few' : st.p < 0.05 ? 'beating' : st.mean > 0 ? 'above-luck' : 'losing';
    return { ...st, open: trades.length - done.length, verdict: verdictKey };
  }

  const VERDICT_TEXT = {
    'none': 'No closed trades yet.',
    'too-few': `Too few trades to judge. You need at least ${MIN_TRADES}; luck dominates short runs.`,
    'beating': 'Making money by more than luck would usually give (p < 0.05). Keep logging: it must hold up.',
    'above-luck': 'In profit, but a run like this happens by luck often. Not proven.',
    'losing': 'At or below zero after fees: this is losing money.',
  };

  /** Running P/L after each closed trade, oldest first. */
  function equityCurve(trades) {
    const done = trades.filter((t) => t.status === 'closed' && t.pnl != null).sort((a, b) => a.closedAt - b.closedAt);
    let total = 0;
    return done.map((t) => (total += t.pnl));
  }

  function groupBy(trades, key) {
    const m = new Map();
    for (const t of trades) {
      const k = key(t);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(t);
    }
    return [...m.entries()].map(([k, list]) => ({ key: k, summary: summarize(list) }));
  }

  function followKey(t) {
    if (!t.call) return 'No signal (your own)';
    return t.call === t.side ? 'Followed the signal' : 'Against the signal';
  }

  // ---------- basis (futures vs spot) ----------

  /**
   * Futures premium over spot, and for a dated contract the cost-of-carry view:
   *   fair value F* = S × (1 + (r − d) × t / 365), with d = 0 for crypto;
   *   annualized basis = (F / S − 1) × 365 / t  (the yield a cash-and-carry trade locks in, before fees).
   * fut, spot: prices. expiry: ms timestamp or null (perpetual). ratePct: yearly rate r in %. now: ms.
   */
  function basis({ fut, spot, expiry, ratePct, now }) {
    if (!(fut > 0) || !(spot > 0)) return null;
    const out = { fut, spot, diff: fut - spot, premium: fut / spot - 1, days: null, annualized: null, fair: null, mispricing: null };
    if (expiry && expiry > now) {
      const days = (expiry - now) / 86400000;
      out.days = days;
      out.annualized = (out.premium * 365) / days;
      out.fair = spot * (1 + ((ratePct || 0) / 100) * (days / 365));
      out.mispricing = fut / out.fair - 1;
    }
    return out;
  }

  /** "OKX:BTCUSDT.P" -> "OKX:BTCUSDT": the usual spot symbol for a perpetual on TradingView. */
  function spotSymbolFor(sym) {
    if (typeof sym !== 'string') return null;
    return /\.P$/i.test(sym) ? sym.slice(0, -2) : null;
  }

  /** Chart timeframe ("1", "5", "60", "1S", "D", "W") in seconds, or null. */
  function resSeconds(res) {
    if (typeof res !== 'string') return null;
    const m = /^(\d*)([SDWM]?)$/.exec(res);
    if (!m) return null;
    const n = m[1] ? +m[1] : 1;
    return n * ({ '': 60, S: 1, D: 86400, W: 604800, M: 2592000 })[m[2]];
  }

  /** Recent prices of one symbol, to look up the price at a moment. */
  class PriceLog {
    constructor(keepMs = 10 * 60000) {
      this.keepMs = keepMs;
      this.items = [];
    }
    push(price, t) {
      this.items.push([t, price]);
      if (this.items[0][0] < t - this.keepMs * 1.5) {
        const cut = t - this.keepMs;
        let k = 0;
        while (k < this.items.length && this.items[k][0] < cut) k++;
        this.items.splice(0, k);
      }
    }
    last() {
      return this.items.length ? this.items[this.items.length - 1] : null;
    }
  }

  const api = {
    SETUPS, MIN_TRADES, MIN_HALF, halves, ALPHA, Z_BEST, zFor, ema, smc, rsi, indicators, signal, levels, netReturn, fundingPeriods, simulate, levelsFor, backtest, stats, range,
    verdict, bestSignal, breakEvenWinRate, tradePnl, closeTrade, summarize, VERDICT_TEXT, equityCurve, groupBy,
    followKey, resSeconds, upperTail, PriceLog, basis, spotSymbolFor,
  };
  root.TVCR = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
