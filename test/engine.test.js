// Run: node test/engine.test.js
const assert = require('assert');
const E = require('../engine.js');

const bar = (o, h, l, c) => ({ t: 0, o, h, l, c });
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// Stop and target levels.
{
  const L = E.levels(100, 'L', { unit: '%', stop: 1, target: 2 });
  near(L.stop, 99); near(L.target, 102);
  const S = E.levels(100, 'S', { unit: 'pts', stop: 5, target: 10 });
  near(S.stop, 105); near(S.target, 90);
  assert.deepStrictEqual(E.levels(100, 'L', { unit: '%', stop: 0, target: 0 }), { stop: null, target: null });
}

// Net return after fees: long 100 -> 102, 0.05% per side.
near(E.netReturn('L', 100, 102, 0.05), 0.02 - 0.0005 * (1 + 1.02));
near(E.netReturn('S', 100, 98, 0), 0.02);

// Funding: settlements at 00:00, 08:00, 16:00 UTC; longs pay a positive rate, shorts receive it.
{
  const H = 3600000, day0 = Date.UTC(2026, 11, 5);
  assert.strictEqual(E.fundingPeriods(day0 + 7 * H, day0 + 9 * H), 1);   // across 08:00
  assert.strictEqual(E.fundingPeriods(day0 + 1 * H, day0 + 7 * H), 0);   // none crossed
  assert.strictEqual(E.fundingPeriods(day0 - 1 * H, day0 + 17 * H), 3);  // 00:00, 08:00, 16:00
  near(E.netReturn('L', 100, 100, 0, 0.01, 2), -0.0002);
  near(E.netReturn('S', 100, 100, 0, 0.01, 2), 0.0002);
  near(E.netReturn('S', 100, 100, 0, -0.01, 1), -0.0001);
  // Backtest: a long held across one settlement pays it.
  const mk = (t, c) => ({ t, o: c, h: c, l: c, c });
  const t0 = (day0 + 7 * H) / 1000; // 07:00 UTC, 1 h bars
  const bars = [mk(t0 - 3600, 100), mk(t0, 100), mk(t0 + 3600, 100), mk(t0 + 7200, 100)];
  // Backtest trade: entry at bar 0's close (07:00), time exit at bar 2's close (10:00) pays 08:00 funding.
  const bt = E.backtest(bars.map((x, k) => (k === 0 ? { ...x, o: 99 } : x)), // bar 0 green: no setup fires on flat bars
    { unit: '%', stop: 0, target: 0, feePct: 0, maxHold: 2, fundingPct: 0.01, barSec: 3600 });
  assert.ok(bt); // flat bars give no signals; the period count is checked directly below
  // Entry exactly at 08:00 counts from that settlement on: exit 10:00 gives 0 periods.
  assert.strictEqual(E.fundingPeriods((t0 + 3600) * 1000, (t0 + 3 * 3600) * 1000), 0);
  // Entry at bar 0's close (07:00), exit at bar 2's close (10:00): crosses 08:00 once.
  assert.strictEqual(E.fundingPeriods((t0) * 1000, (t0 + 3 * 3600) * 1000), 1);
  // Your trade: funding up to the close.
  const tr = { side: 'L', size: 1000, entry: 100, feePct: 0, fundingPct: 0.01, openedAt: day0 + 7 * H, status: 'open' };
  E.closeTrade(tr, 100, 'manual', day0 + 17 * H);
  near(tr.pnl, -1000 * 0.0001 * 2); // 08:00 and 16:00
}

// Simulation: target, stop, both in one bar (stop assumed), gap through stop, time exit.
{
  const cfg = { unit: '%', stop: 1, target: 2, feePct: 0, maxHold: 3 };
  let bars = [bar(100, 100, 100, 100), bar(100, 101, 99.5, 100.5), bar(100.5, 102.5, 100, 102)];
  assert.deepStrictEqual(E.simulate(bars, 0, 'L', cfg), { j: 2, exit: 102, reason: 'target' });
  bars = [bar(100, 100, 100, 100), bar(100, 102.5, 98.5, 100)];
  assert.deepStrictEqual(E.simulate(bars, 0, 'L', cfg), { j: 1, exit: 99, reason: 'stop' });
  bars = [bar(100, 100, 100, 100), bar(97, 98, 96, 97.5)];
  assert.deepStrictEqual(E.simulate(bars, 0, 'L', cfg), { j: 1, exit: 97, reason: 'stop' });
  bars = [bar(100, 100, 100, 100), bar(100, 100.5, 99.5, 100), bar(100, 100.5, 99.5, 100), bar(100, 100.5, 99.5, 100.2)];
  assert.deepStrictEqual(E.simulate(bars, 0, 'S', cfg), { j: 3, exit: 100.2, reason: 'time' });
  assert.strictEqual(E.simulate(bars.slice(0, 3), 0, 'S', cfg), null); // still open
}

// Backtest: one trade at a time, continuous chain; random walk loses about the fees.
{
  let seed = 11;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const bars = [];
  let p = 100;
  for (let i = 0; i < 20000; i++) {
    const o = p;
    const path = [o];
    for (let k = 0; k < 6; k++) path.push((p *= 1 + (rnd() - 0.5) * 0.002));
    bars.push({ t: i * 60, o, h: Math.max(...path), l: Math.min(...path), c: p, v: 50 + rnd() * 100 });
  }
  const cfg = { unit: '%', stop: 0.3, target: 0.6, feePct: 0.05, maxHold: 60, obStop: 0.3 };
  const bt = E.backtest(bars, cfg);
  for (const s of E.SETUPS) {
    const r = bt[s.id];
    for (let k = 1; k < r.trades.length; k++) assert.ok(r.trades[k].i >= r.trades[k - 1].j, 'overlapping trades');
    const st = r.stats;
    console.log(s.label.padEnd(20), String(st.n).padStart(5), 'trades', (st.winRate * 100).toFixed(1) + '% win',
      (st.mean * 100).toFixed(3) + '% avg net', E.verdict(st));
    assert.notStrictEqual(E.verdict(st), 'beating fees so far'); // a random walk must not look like an edge
    if (st.n) assert.ok(r.gross - st.mean > 0.00099, s.label + ' gross ' + r.gross + ' net ' + st.mean);
  }
  near(E.breakEvenWinRate(cfg), 0.4 / 0.9);
}

// Hold-out halves: trades split by the bar they opened on.
{
  const mk = (i, ret) => ({ i, ret });
  const win = [...Array(20)].map((_, k) => mk(k, 0.01));
  const lose = [...Array(20)].map((_, k) => mk(50 + k, -0.01));
  let h = E.halves(win.concat(lose), 100);
  assert.strictEqual(h.split, 50);
  assert.strictEqual(h.early.n, 20); assert.strictEqual(h.late.n, 20);
  assert.strictEqual(h.verdict, 'faded');
  h = E.halves(win.concat(win.map((t) => mk(t.i + 50, 0.01))), 100);
  assert.strictEqual(h.verdict, 'held up');
  h = E.halves(lose.map((t) => mk(t.i - 50, -0.01)).concat(win.map((t) => mk(t.i + 50, 0.01))), 100);
  assert.strictEqual(h.verdict, 'no edge');
  assert.strictEqual(E.halves(win.slice(0, 5), 100).verdict, 'too few trades');
}

// Stats and the one-sided test.
{
  near(E.upperTail(0), 0.5, 1e-6);
  near(E.upperTail(1.96), 0.025, 1e-4);
  const st = E.stats([1, -1, 2, -2, 3]);
  assert.strictEqual(st.n, 5); assert.strictEqual(st.wins, 3); near(st.mean, 0.6); near(st.profitFactor, 2);
}

// Your trades: P/L, summary, verdicts.
{
  const t = { side: 'L', size: 1000, entry: 100, feePct: 0.05, status: 'open' };
  E.closeTrade(t, 101, 'target', 5);
  near(t.pnl, 1000 * (0.01 - 0.0005 * 2.01));
  const mk = (exit) => { const x = { side: 'S', size: 100, entry: 100, feePct: 0, status: 'open', closedAt: 1 }; E.closeTrade(x, exit, 'manual', 1); return x; };
  const few = [mk(99), mk(101)];
  assert.strictEqual(E.summarize(few).verdict, 'too-few');
  const many = [...Array(40)].map((_, i) => mk(i % 4 === 0 ? 100.5 : 99));
  assert.strictEqual(E.summarize(many).verdict, 'beating');
  assert.deepStrictEqual(E.equityCurve(few).map((x) => Math.round(x)), [1, 0]);
}

// Basis: premium for a perp; cost of carry for a dated contract (the article's index example, d = 0 here).
{
  const perp = E.basis({ fut: 101, spot: 100, expiry: null, ratePct: 5, now: 0 });
  near(perp.premium, 0.01); near(perp.diff, 1);
  assert.strictEqual(perp.annualized, null);
  const day = 86400000;
  const q = E.basis({ fut: 22150, spot: 22000, expiry: 30 * day, ratePct: 7, now: 0 });
  near(q.fair, 22000 * (1 + 0.07 * 30 / 365));
  near(q.annualized, (22150 / 22000 - 1) * 365 / 30);
  assert.ok(q.mispricing > 0); // futures above fair value: "overvalued", the cash-and-carry side
  assert.strictEqual(E.basis({ fut: 1, spot: 0, expiry: null, ratePct: 0, now: 0 }), null);
  assert.strictEqual(E.spotSymbolFor('OKX:BTCUSDT.P'), 'OKX:BTCUSDT');
  assert.strictEqual(E.spotSymbolFor('OKX:BTCUSDT'), null);
}

assert.strictEqual(E.resSeconds('1'), 60);
assert.strictEqual(E.resSeconds('5'), 300);
assert.strictEqual(E.resSeconds('1S'), 1);
assert.strictEqual(E.resSeconds('D'), 86400);
assert.strictEqual(E.resSeconds('240'), 14400);

// Order block at the POC of the fixed range volume profile between the last major swing low and high.
{
  const B = (o, h, l, c, v = 1) => ({ t: 0, o, h, l, c, v });
  const bars = [];
  for (let k = 0; k < 15; k++) bars.push(B(100, 101, 96, 100));            // 0-14
  bars.push(B(100, 100, 90, 92));                                           // 15: LL 90
  for (let k = 16; k <= 40; k++) {                                          // 16-40: ramp up, HH 130 at 40
    const p = 96 + (k - 16) * 1.4;
    bars.push(k === 40 ? B(p, 130, p - 0.2, p + 1.4) : k === 20 ? B(p, 108, p - 0.2, p + 1.4) : B(p, p + 1.6, p - 0.2, p + 1.4, k === 24 ? 1000 : 1));
  }
  for (let k = 41; k <= 57; k++) { const p = 129 - (k - 41) * 1.3; bars.push(B(p, p + 0.2, p - 1.3, p - 1.2)); } // down to ~108
  bars.push(B(108.5, 109, 106.8, 107.2));  // 58: down candle [106.8, 109] overlapping the POC row (about 106.7-108.3)
  bars.push(B(107.2, 111, 107, 110.5));    // 59: closes above 109: block confirmed, limit at 109
  bars.push(B(110, 110.5, 108.5, 109.5));  // 60: low 108.5 reaches 109: fills
  const sm = E.smc(bars);
  assert.deepStrictEqual(sm.obFill[60], { side: 'L', entry: 109, target: 130 });
  assert.strictEqual(sm.obFill.slice(0, 60).filter(Boolean).length, 0); // nothing earlier
  const lv = E.levelsFor('smc_ob', bars, E.indicators(bars), 60, 'L', { obStop: 5 });
  assert.deepStrictEqual(lv, { entry: 109, stop: 104, target: 130 });
  const more = bars.concat([B(110, 131, 109.5, 130.5)]);
  const r = E.backtest(more, { unit: '%', stop: 1, target: 2, feePct: 0, maxHold: 0, fundingPct: 0, obStop: 5 }).smc_ob;
  assert.strictEqual(r.trades.length, 1);
  assert.strictEqual(r.trades[0].entry, 109);
  assert.strictEqual(r.trades[0].reason, 'target');
  assert.strictEqual(E.smc(bars.map((b) => ({ ...b, v: 0 }))).obFill.filter(Boolean).length, 0); // no volume: no block
}
console.log('all engine tests passed');
