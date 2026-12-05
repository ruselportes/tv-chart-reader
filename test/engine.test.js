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

// Signals.
{
  const bars = [bar(1, 1, 1, 2), bar(2, 2, 2, 3), bar(3, 3, 3, 4)]; // three green
  const ind = E.indicators(bars);
  assert.strictEqual(E.signal('follow', bars, ind, 2), 'L');
  assert.strictEqual(E.signal('fade', bars, ind, 2), 'S');
  assert.strictEqual(E.signal('streak3', bars, ind, 2), 'S');
  assert.strictEqual(E.signal('streak3', bars, ind, 1), null);
}
{
  // Breakout: close above the previous 20 highs.
  const bars = [];
  for (let i = 0; i < 20; i++) bars.push(bar(100, 101, 99, 100));
  bars.push(bar(100, 102, 100, 101.5));
  assert.strictEqual(E.signal('breakout', bars, E.indicators(bars), 20), 'L');
  // Volume breakout: same breakout, but only with volume above 1.5x the 20-bar average.
  bars.forEach((b) => (b.v = 100));
  bars[20].v = 150;
  assert.strictEqual(E.signal('volbreak', bars, E.indicators(bars), 20), null);
  bars[20].v = 151;
  assert.strictEqual(E.signal('volbreak', bars, E.indicators(bars), 20), 'L');
  delete bars[5].v; // a chart without volume gives no signal
  assert.strictEqual(E.signal('volbreak', bars, E.indicators(bars), 20), null);
}
{
  // RSI: 100 when only gains; known value for a simple series.
  const xs = [];
  for (let i = 0; i < 20; i++) xs.push(i);
  assert.strictEqual(E.rsi(xs, 14)[19], 100);
  const e = E.ema([1, 2, 3, 4, 5], 3);
  assert.deepStrictEqual(e.slice(0, 2), [null, null]);
  near(e[2], 2); near(e[3], 3); near(e[4], 4);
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
  const cfg = { unit: '%', stop: 0.3, target: 0.6, feePct: 0.05, maxHold: 60 };
  const bt = E.backtest(bars, cfg);
  for (const s of E.SETUPS) {
    const r = bt[s.id];
    for (let k = 1; k < r.trades.length; k++) assert.ok(r.trades[k].i >= r.trades[k - 1].j, 'overlapping trades');
    const st = r.stats;
    console.log(s.label.padEnd(16), String(st.n).padStart(5), 'trades', (st.winRate * 100).toFixed(1) + '% win',
      (st.mean * 100).toFixed(3) + '% avg net', E.verdict(st));
    assert.ok(st.n > 30);
    assert.notStrictEqual(E.verdict(st), 'beating fees so far');
  }
  near(E.breakEvenWinRate(cfg), 0.4 / 0.9);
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

assert.strictEqual(E.resSeconds('1'), 60);
assert.strictEqual(E.resSeconds('5'), 300);
assert.strictEqual(E.resSeconds('1S'), 1);
assert.strictEqual(E.resSeconds('D'), 86400);
assert.strictEqual(E.resSeconds('240'), 14400);

console.log('all engine tests passed');
