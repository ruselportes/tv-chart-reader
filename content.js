// The floating panel on the TradingView chart page (extension's isolated world).
// Receives the chart's bars and prices from hook.js, backtests the setups on them, shows the signal with its
// stop and target, and keeps your futures trade log.
(() => {
  'use strict';
  if (window.top !== window || window.__tvcrPanel) return;
  window.__tvcrPanel = true;
  const E = globalThis.TVCR;

  const DEFAULTS = { size: 100, unit: '%', stop: 0.3, target: 0.6, feePct: 0.05, maxHold: 60, rule: 'best', spotSym: '', expiry: '', ratePct: 5, fundingPct: 0.01, obStop: 500 };
  const TEXT_KEYS = ['rule', 'unit', 'spotSym', 'expiry'];
  const LABEL = Object.fromEntries(E.SETUPS.map((s) => [s.id, s.label]));
  LABEL.best = 'Best setup (auto)';
  const store = chrome.storage.local;
  const VERSION = (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || 'dev';

  let settings = { ...DEFAULTS };
  let trades = [];
  let view = { left: null, top: 90, collapsed: false, tab: 'reader' };
  let sockets = 0;
  let ready = false;
  let tradesDirty = true;
  let openSig = '';

  // The chart series the panel follows (the last one TradingView set up), its bars, and the backtest on them.
  let active = null; // { key, sym, res }
  let bars = new Map(); // bar time (s) -> { t, o, h, l, c }
  let closed = [];      // finished bars, oldest first (every bar except the newest, which is still forming)
  let bt = null;
  let dec = null;       // decimals the chart's prices use, to round stop and target levels
  let btDirty = false;
  const prices = new Map(); // symbol -> PriceLog
  const barSeen = new Map(); // symbol -> time of its last chart bar update

  /** Funding applies to perpetual charts only (TradingView names them with a .P suffix). */
  const isPerp = (sym) => typeof sym === 'string' && /\.P$/i.test(sym);

  function cfg() {
    return {
      obStop: settings.obStop, unit: settings.unit, stop: settings.stop, target: settings.target, feePct: settings.feePct, maxHold: settings.maxHold,
      fundingPct: active && isPerp(active.sym) ? settings.fundingPct : 0,
      barSec: (active && E.resSeconds(active.res)) || 60,
    };
  }

  // ---------- data from hook.js ----------

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__tvcr !== 1) return;
    const d = e.data;
    if (d.type === 'socket') sockets++;
    else if (d.type === 'series' && typeof d.key === 'string') {
      active = { key: d.key, sym: String(d.sym), res: d.res };
      bars = new Map();
      closed = [];
      bt = null;
      btDirty = true;
    } else if (d.type === 'bars' && active && d.key === active.key && Array.isArray(d.bars)) {
      const before = closed.length ? closed[closed.length - 1].t : null;
      const first = closed.length ? closed[0].t : null;
      for (const v of d.bars) bars.set(v[0], { t: v[0], o: v[1], h: v[2], l: v[3], c: v[4], v: v[5] });
      const all = [...bars.values()].sort((a, b) => a.t - b.t);
      closed = all.slice(0, -1);
      const last = closed.length ? closed[closed.length - 1].t : null;
      if (last !== before || (closed.length && closed[0].t !== first)) btDirty = true;
    } else if (d.type === 'tick' && typeof d.sym === 'string') {
      // Quotes and chart bars can differ by a hair; a symbol on the chart uses its bar updates only.
      if (d.src === 'du') barSeen.set(d.sym, +d.t);
      else if (+d.t - (barSeen.get(d.sym) || 0) < 15000) return;
      onTick(d.sym, +d.price, +d.t);
    }
  });

  function onTick(sym, price, t) {
    if (!Number.isFinite(price) || !Number.isFinite(t)) return;
    let log = prices.get(sym);
    if (!log) prices.set(sym, (log = new E.PriceLog()));
    log.push(price, t);
    // Your open trades on this symbol close when the price reaches their stop or target.
    let changed = false;
    for (const tr of trades) {
      if (tr.status !== 'open' || tr.asset !== sym) continue;
      const long = tr.side === 'L';
      if (tr.stop != null && (long ? price <= tr.stop : price >= tr.stop)) { E.closeTrade(tr, tr.stop, 'stop', t); changed = true; }
      else if (tr.target != null && (long ? price >= tr.target : price <= tr.target)) { E.closeTrade(tr, tr.target, 'target', t); changed = true; }
    }
    if (changed) saveTrades();
  }

  const lastPrice = (sym) => {
    const l = sym && prices.get(sym);
    const x = l && l.last();
    return x ? x[1] : null;
  };

  // ---------- basis: chart futures vs spot ----------

  let basisNow = null;   // { spotSym, b } or { spotSym, missing } for the chart symbol
  let basisKey = null;   // futures|spot pair the history belongs to
  let basisHist = [];    // [time ms, premium], one a second, last 60 minutes
  const BASIS_STALE_MS = 5 * 60000;

  function spotSym() {
    return settings.spotSym || (active ? E.spotSymbolFor(active.sym) : null);
  }

  /** Dated contracts on OKX and Binance settle at 08:00 UTC on their expiry day. */
  function expiryMs() {
    const t = settings.expiry ? Date.parse(settings.expiry + 'T08:00:00Z') : NaN;
    return Number.isFinite(t) ? t : null;
  }

  function sampleBasis(now) {
    const sym = spotSym();
    if (!active || !sym) { basisNow = sym ? null : { spotSym: null }; return; }
    const key = active.sym + '|' + sym;
    if (key !== basisKey) { basisKey = key; basisHist = []; }
    const log = prices.get(sym);
    const sx = log && log.last();
    const fut = lastPrice(active.sym);
    if (!sx || now - sx[0] > BASIS_STALE_MS || fut == null) { basisNow = { spotSym: sym, missing: true }; return; }
    const b = E.basis({ fut, spot: sx[1], expiry: expiryMs(), ratePct: settings.ratePct, now });
    basisNow = { spotSym: sym, b };
    if (b && (!basisHist.length || now - basisHist[basisHist.length - 1][0] >= 1000)) {
      basisHist.push([now, b.premium]);
      while (basisHist.length && basisHist[0][0] < now - 3600000) basisHist.shift();
    }
  }

  // ---------- signal ----------

  function currentSignal() {
    if (!bt || !active) return null;
    return E.bestSignal(bt, settings.rule === 'best' ? null : settings.rule);
  }

  // ---------- your trades ----------

  function logTrade(side) {
    const now = Date.now();
    const entry = lastPrice(active && active.sym);
    const sig = currentSignal();
    const lv = entry == null ? { stop: null, target: null } : (sig && sig.side === side && sig.levels) || E.levels(entry, side, cfg());
    trades.push({
      id: now, openedAt: now, asset: active ? active.sym : '?', side, size: settings.size, feePct: settings.feePct,
      fundingPct: active && isPerp(active.sym) ? settings.fundingPct : 0,
      entry, stop: lv.stop, target: lv.target, exit: null, closedAt: null, reason: null, pnl: null,
      status: entry == null ? 'closed' : 'open', setup: sig ? sig.setup : null, call: sig ? sig.side : null,
    });
    if (entry == null) alert('No live price yet, so the entry is unknown. Use Edit on the trade to enter it.');
    saveTrades();
  }

  function closeNow(id) {
    const t = trades.find((x) => x.id === id);
    const p = t && lastPrice(t.asset);
    if (!t || p == null) return alert('No live price for this symbol. Use Edit to enter the exit.');
    E.closeTrade(t, p, 'manual', Date.now());
    saveTrades();
  }

  function editTrade(id) {
    const t = trades.find((x) => x.id === id);
    if (!t) return;
    const ask = (label, cur) => {
      const s = prompt(`${label} (your exchange's fill price):`, cur == null ? '' : String(cur));
      if (s === null) return undefined;
      const v = Number(s);
      return s.trim() !== '' && Number.isFinite(v) && v > 0 ? v : null;
    };
    const entry = ask('Entry price', t.entry);
    if (entry === undefined) return;
    const exit = ask('Exit price (leave empty if still open)', t.exit);
    if (exit === undefined) return;
    t.entry = entry;
    if (exit != null && entry != null) E.closeTrade(t, exit, 'edited', t.closedAt || Date.now());
    else {
      t.exit = null; t.pnl = null; t.reason = null; t.closedAt = null;
      t.status = entry != null ? 'open' : 'closed';
    }
    saveTrades();
  }

  function deleteTrade(id) {
    trades = trades.filter((x) => x.id !== id);
    saveTrades();
  }

  function saveTrades() {
    tradesDirty = true;
    openSig = '';
    store.set({ trades });
  }

  function exportCsv() {
    const cols = ['opened', 'closed', 'asset', 'side', 'size', 'entry', 'stop', 'target', 'exit', 'reason', 'feePct',
      'pnl', 'setup', 'signal', 'followed'];
    const q = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const iso = (x) => (x ? new Date(x).toISOString() : '');
    const rows = trades.map((t) => [iso(t.openedAt), iso(t.closedAt), t.asset, t.side === 'L' ? 'LONG' : 'SHORT', t.size,
      t.entry, t.stop, t.target, t.exit, t.reason, t.feePct, t.pnl, t.setup, t.call, E.followKey(t)].map(q).join(','));
    const blob = new Blob([[cols.join(',')].concat(rows).join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `tv-chart-reader-trades-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---------- panel ----------

  const CSS = `
:host{all:initial}
.box{width:430px;font:12px/1.4 -apple-system,"Segoe UI",Roboto,sans-serif;color:#d1d4dc;background:#1e222d;
  border:1px solid #363a45;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.45);overflow:hidden}
.bar{display:flex;align-items:center;gap:8px;padding:6px 8px;background:#2a2e39;cursor:move;user-select:none;touch-action:none}
.bar b{color:#fff}
#mini{margin-left:auto;font-weight:600}
button{font:inherit;color:#d1d4dc;background:#2a2e39;border:1px solid #434651;border-radius:4px;padding:3px 8px;cursor:pointer}
button:hover{background:#363a45}
.collapsed #body{display:none}
.tabs{display:flex;border-bottom:1px solid #363a45}
.tabs button{flex:1;border:0;border-radius:0;background:none;padding:6px}
.tabs button.on{color:#fff;box-shadow:inset 0 -2px #2962ff}
section{padding:8px;max-height:72vh;overflow-y:auto;overflow-x:hidden}
section[hidden]{display:none}
.call{font-size:22px;font-weight:700;text-align:center;padding:6px;border-radius:6px;background:#2a2e39;margin-top:4px}
.L{color:#26a69a}.S{color:#ef5350}
.muted{color:#787b86}.small{font-size:11px}
.center{text-align:center}
.notice{color:#f0b90b}
table{width:100%;border-collapse:collapse;margin:6px 0}
td,th{padding:2px 3px;text-align:left;border-bottom:1px solid #2a2e39;font-weight:normal;white-space:nowrap}
td.verdict{white-space:normal;line-height:1.2}
th{color:#787b86}
td.num,th.num{text-align:right}
tr.sel td{background:#262b38}
.row{display:flex;gap:6px;margin:6px 0}
.row button{flex:1}
button.long{background:#26a69a;border-color:#26a69a;color:#fff;font-weight:700}
button.short{background:#ef5350;border-color:#ef5350;color:#fff;font-weight:700}
.trade{padding:4px 0;border-bottom:1px solid #2a2e39}
.trade .row{margin:3px 0}
.trade .row button{padding:1px 4px}
label{display:flex;justify-content:space-between;align-items:center;margin:5px 0;gap:8px}
input,select{font:inherit;color:#d1d4dc;background:#131722;border:1px solid #434651;border-radius:4px;padding:2px 4px;width:160px}
canvas{display:block;width:100%;height:90px;background:#131722;border-radius:4px;margin:6px 0}
.warn{color:#787b86;font-size:11px;margin-top:6px}
.hold{margin:2px 0 6px}
.holdhead{display:flex;align-items:center;justify-content:space-between;gap:8px}
.holdhead button{padding:1px 6px}
.basis{background:#2a2e39;border-radius:6px;padding:5px 7px;margin:4px 0 6px}
input[type=text]{width:180px}`;

  const HTML = `
<div class="box" id="box">
  <div class="bar" id="bar"><b>Chart Reader</b><span class="muted small">v${VERSION}</span><span id="mini"></span><button id="min" title="Shrink or expand">–</button></div>
  <div id="body">
    <div class="tabs" id="tabs">
      <button data-tab="reader">Signals</button><button data-tab="trades">My trades</button><button data-tab="settings">Settings</button>
    </div>
    <section id="tab-reader">
      <div id="feed" class="small muted center"></div>
      <div id="call" class="call">No signal</div>
      <div id="lv" class="small center"></div>
      <div id="sub" class="small muted center"></div>
      <div id="dec" class="small center"></div>
      <table id="rules"></table>
      <div class="hold">
        <div class="holdhead"><b>Hold-out check</b><button id="reveal" class="small"></button></div>
        <div id="holdnote" class="small muted"></div>
        <table id="holdout"></table>
      </div>
      <div id="basis" class="basis small"></div>
      <div class="small muted">Opened a position at your exchange? Log it here:</div>
      <div class="row"><button id="logL" class="long">+ LONG</button><button id="logS" class="short">+ SHORT</button></div>
      <div id="open"></div>
      <div class="warn" id="be"></div>
    </section>
    <section id="tab-trades" hidden></section>
    <section id="tab-settings" hidden>
      <label>Position size (USDT) <input id="s-size" type="number" min="0" step="any"></label>
      <label>Stop and target in <select id="s-unit"><option value="%">% of entry</option><option value="pts">price points</option></select></label>
      <label>Stop loss <input id="s-stop" type="number" min="0" step="any"></label>
      <label>Take profit <input id="s-target" type="number" min="0" step="any"></label>
      <label title="Order block setup only: stop distance from its entry, in price points. Target is the previous HH / LL.">Order block stop (price points) <input id="s-obStop" type="number" min="0" step="any"></label>
      <label>Taker fee % per side <input id="s-feePct" type="number" min="0" step="any"></label>
      <label title="Positive: longs pay, shorts receive. Charged at 00:00, 08:00 and 16:00 UTC. Perpetual (.P) charts only.">Funding % per 8 h (perps) <input id="s-fundingPct" type="number" step="any"></label>
      <label>Max hold (bars, 0 = none) <input id="s-maxHold" type="number" min="0" step="1"></label>
      <label>Spot symbol (basis) <input id="s-spotSym" type="text" placeholder="auto: chart symbol without .P"></label>
      <label>Expiry (dated futures only) <input id="s-expiry" type="date"></label>
      <label>Rate r, % per year <input id="s-ratePct" type="number" min="0" step="any"></label>
      <label>Setup for the signal <select id="s-rule">
        ${E.SETUPS.map((s) => `<option value="${s.id}">${s.label}</option>`).join('')}<option value="best">Best setup (auto)</option>
      </select></label>
      <div class="warn">Use your exchange's real fee and your real stop and target, so the backtest and your trades are scored right.
        The backtest reruns on the chart's history whenever you change these. Tuning them until the history looks good
        makes the record look better than it will trade.</div>
    </section>
  </div>
</div>`;

  let host, root, $;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const pct = (x, d = 1) => (x == null || !Number.isFinite(x) ? '–' : (x * 100).toFixed(d) + '%');
  const money = (x) => (x == null || !Number.isFinite(x) ? '–' : (x < 0 ? '-' : '+') + Math.abs(x).toFixed(2));
  const px = (x) => (x == null || !Number.isFinite(x) ? '–' : String(+x.toPrecision(8)));
  /** A stop or target price, rounded to the chart's price precision. */
  const pxl = (x) => (x == null || !Number.isFinite(x) || dec == null ? px(x) : x.toFixed(dec));
  function decimalsOf(list) {
    let d = 0;
    for (const b of list.slice(-100)) {
      for (const v of [b.o, b.h, b.l, b.c]) {
        const frac = String(+v.toPrecision(10)).split('.')[1];
        if (frac && !/e/i.test(frac)) d = Math.max(d, frac.length);
      }
    }
    return Math.min(d, 8);
  }
  const sideText = (s) => (s === 'L' ? '▲ LONG' : s === 'S' ? '▼ SHORT' : 'No signal');
  const reasonText = { stop: 'stop', target: 'target', manual: 'closed', edited: 'edited', time: 'time' };

  function build() {
    host = document.createElement('div');
    host.style.cssText = 'position:fixed;z-index:2147483000;top:90px;right:16px';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>${HTML}`;
    $ = (id) => root.getElementById(id);
    document.documentElement.appendChild(host);
    if (view.left != null) place(view.left, view.top);
    $('box').classList.toggle('collapsed', !!view.collapsed);
    showTab(view.tab || 'reader');
    for (const key of Object.keys(DEFAULTS)) $('s-' + key).value = settings[key];

    $('min').onclick = () => {
      view.collapsed = !view.collapsed;
      $('box').classList.toggle('collapsed', view.collapsed);
      store.set({ view });
    };
    $('tabs').onclick = (e) => {
      const b = e.target.closest('[data-tab]');
      if (b) showTab(b.dataset.tab);
    };
    $('reveal').onclick = () => {
      view.showLate = !view.showLate;
      store.set({ view });
    };
    $('logL').onclick = () => logTrade('L');
    $('logS').onclick = () => logTrade('S');

    root.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.close) return closeNow(+b.dataset.close);
      if (b.dataset.edit) return editTrade(+b.dataset.edit);
      if (b.dataset.del) return deleteTrade(+b.dataset.del);
      if (b.id === 'csv') return exportCsv();
      if (b.id === 'wipe' && confirm('Delete all logged trades? This cannot be undone.')) {
        trades = [];
        saveTrades();
      }
    });

    for (const key of Object.keys(DEFAULTS)) $('s-' + key).addEventListener('change', onSetting);

    // Drag by the title bar.
    const bar = $('bar');
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = host.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      bar.setPointerCapture(e.pointerId);
      const move = (ev) => place(ev.clientX - dx, ev.clientY - dy);
      const up = () => {
        bar.removeEventListener('pointermove', move);
        bar.removeEventListener('pointerup', up);
        store.set({ view });
      };
      bar.addEventListener('pointermove', move);
      bar.addEventListener('pointerup', up);
    });
  }

  function place(left, top) {
    left = Math.max(0, Math.min(left, innerWidth - 80));
    top = Math.max(0, Math.min(top, innerHeight - 30));
    host.style.left = left + 'px';
    host.style.top = top + 'px';
    host.style.right = 'auto';
    view.left = left;
    view.top = top;
  }

  function showTab(tab) {
    view.tab = tab;
    for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === tab);
    for (const t of ['reader', 'trades', 'settings']) $('tab-' + t).hidden = t !== tab;
    if (tab === 'trades') tradesDirty = true;
    store.set({ view });
  }

  function onSetting(e) {
    const key = e.target.id.slice(2);
    let v = e.target.value;
    if (key === 'spotSym') v = v.trim().toUpperCase();
    if (!TEXT_KEYS.includes(key)) {
      v = Number(v);
      if (!Number.isFinite(v) || (v < 0 && key !== 'fundingPct')) {
        e.target.value = settings[key];
        return;
      }
      if (key === 'maxHold') v = Math.round(v);
    }
    settings[key] = v;
    store.set({ settings });
    btDirty = true;
  }

  function renderReader(now) {
    const price = lastPrice(active && active.sym);
    const resSec = active && E.resSeconds(active.res);
    $('feed').textContent = !sockets
      ? 'No TradingView data yet. If this stays, reload the chart page.'
      : !active
        ? 'Waiting for the chart. Change the symbol or timeframe once if this stays.'
        : `${active.sym} · ${active.res || '?'} · ${px(price)} · ${closed.length} bars` +
          (closed.length ? ` since ${new Date(closed[0].t * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : '');

    const sig = currentSignal();
    const lastBar = closed.length ? closed[closed.length - 1] : null;
    let left = null;
    if (resSec && bars.size) {
      const forming = Math.max(...bars.keys());
      left = Math.max(0, Math.ceil(forming + resSec - now / 1000));
    }
    $('call').textContent = sideText(sig && sig.side);
    $('call').className = 'call ' + (sig ? sig.side : '');
    $('mini').textContent = sideText(sig && sig.side) + (left != null ? ` · ${fmtLeft(left)}` : '');
    $('mini').className = sig ? sig.side : '';
    if (sig && lastBar) {
      const lv = sig.levels || E.levels(lastBar.c, sig.side, cfg());
      $('lv').innerHTML = `Signal close ${px(lastBar.c)} · <span class="S">stop ${pxl(lv.stop)}</span> · <span class="L">target ${pxl(lv.target)}</span>`;
    } else $('lv').textContent = '';
    $('sub').textContent = `${LABEL[settings.rule]}${sig && settings.rule === 'best' ? ': ' + LABEL[sig.setup] : ''}` +
      (left != null ? ` · bar closes in ${fmtLeft(left)}` : '');
    $('dec').innerHTML = sig
      ? `<b class="${sig.decision === 'TAKE' ? 'L' : 'muted'}">${sig.decision}</b>: ${esc(sig.reason)}` +
        (sig.n > 1 ? ` · avg net ${pct(sig.mean, 3)} (${pct(sig.low, 3)} to ${pct(sig.high, 3)})` : '')
      : '';

    let rows = '<tr><th>Setup</th><th>Now</th><th class="num">Trades</th><th class="num">Win</th><th class="num" title="Average return per trade before fees and funding">Gross</th><th class="num" title="Average return per trade after fees and funding">Net</th><th class="num">PF</th><th>Verdict</th></tr>';
    for (const s of E.SETUPS) {
      const r = bt && bt[s.id];
      const st = r ? r.stats : { n: 0 };
      const c = r && r.call;
      const pf = st.profitFactor;
      rows += `<tr class="${sig && sig.setup === s.id ? 'sel' : ''}"><td>${s.label}</td>` +
        `<td class="${c || ''}">${c === 'L' ? '▲' : c === 'S' ? '▼' : '–'}${r && r.open ? '<span class="muted small" title="A backtest trade is still open">●</span>' : ''}</td>` +
        `<td class="num">${st.n}</td><td class="num">${pct(st.winRate, 0)}</td><td class="num">${pct(r ? r.gross : null, 3)}</td><td class="num">${pct(st.mean, 3)}</td>` +
        `<td class="num">${pf == null ? '–' : pf === Infinity ? '∞' : pf.toFixed(2)}</td><td class="small verdict">${r ? E.verdict(st) : '–'}</td></tr>`;
    }
    $('rules').innerHTML = rows;
    const be = E.breakEvenWinRate(cfg());
    $('be').textContent = (be != null ? `With these stop, target and fees you need a ${pct(be)} win rate to break even. ` : '') +
      'Backtest: entry at the signal bar\'s close; if a bar touches both stop and target, the stop is counted. ' +
      (cfg().fundingPct ? `Funding ${settings.fundingPct}% per 8 h is included (longs pay when positive). ` : 'No funding (not a perpetual chart). ') +
      'No slippage. Not financial advice.';
    renderHoldout();
    renderBasis(now);
    renderOpen(now);
  }

  const fmtLeft = (s) => (s >= 3600 ? Math.floor(s / 3600) + 'h' : s >= 60 ? Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0') + 's' : s + 's');

  /**
   * Earlier half vs later half of the history. The later half stays hidden until you ask, so you can tune
   * settings on the earlier half without peeking at the check.
   */
  function renderHoldout() {
    const show = !!view.showLate;
    $('reveal').textContent = show ? 'Hide later half' : 'Show later half';
    const any = bt && E.SETUPS.map((s) => bt[s.id]).find((r) => r && r.halves);
    const split = any ? any.halves.split : null;
    const when = split != null && closed[split]
      ? new Date(closed[split].t * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : null;
    $('holdnote').textContent = when
      ? `Split at ${when}. Tune your settings looking only at the earlier half, then show the later half once.`
      : 'Waiting for bars.';
    let rows = '<tr><th>Setup</th><th class="num">Earlier net</th><th class="num">Later net</th><th>Result</th></tr>';
    for (const s of E.SETUPS) {
      const h = bt && bt[s.id] && bt[s.id].halves;
      if (!h) continue;
      const cell = (st) => `${pct(st.mean, 3)} <span class="muted small">(${st.n})</span>`;
      const res = !show ? '<span class="muted">hidden</span>'
        : `<span class="${h.verdict === 'held up' ? 'L' : h.verdict === 'faded' ? 'S' : 'muted'}">${h.verdict}</span>`;
      rows += `<tr><td>${s.label}</td><td class="num">${cell(h.early)}</td>` +
        `<td class="num">${show ? cell(h.late) : '<span class="muted">●●●</span>'}</td><td class="small verdict">${res}</td></tr>`;
    }
    $('holdout').innerHTML = rows;
  }

  const signed = (x, d) => (x == null || !Number.isFinite(x) ? '–' : (x > 0 ? '+' : '') + (x * 100).toFixed(d) + '%');

  function renderBasis(now) {
    const el = $('basis');
    const n = basisNow;
    if (!active || !n) { el.innerHTML = ''; return; }
    if (!n.spotSym) {
      el.innerHTML = '<b>Basis</b> <span class="muted">Set the spot symbol in Settings to compare this chart with spot.</span>';
      return;
    }
    if (n.missing || !n.b) {
      el.innerHTML = `<b>Basis</b> <span class="muted">No live price for ${esc(n.spotSym)}. Add it to your TradingView watchlist, ` +
        'or set the spot symbol in Settings.</span>';
      return;
    }
    const b = n.b;
    let html = `<b>Basis</b> ${esc(n.spotSym)} ${px(b.spot)} · futures ${px(b.fut)} · premium ` +
      `<b class="${b.premium < 0 ? 'S' : 'L'}">${signed(b.premium, 3)}</b> (${b.diff > 0 ? '+' : ''}${px(b.diff)})`;
    if (b.days != null) {
      html += `<div>${b.days.toFixed(1)} days to expiry · annualized basis <b>${signed(b.annualized, 2)}</b> vs r ${settings.ratePct}%</div>` +
        `<div>Fair value S × (1 + r × t/365) = ${pxl(b.fair)} · futures ${signed(b.mispricing, 3)} vs fair</div>` +
        '<div class="muted">Above fair: cash-and-carry side (buy spot, short futures). Below: the reverse. Before fees.</div>';
    } else if (settings.expiry) {
      html += '<div class="notice">The expiry in Settings is in the past.</div>';
    } else {
      const xs = basisHist.map((h) => h[1]);
      if (xs.length >= 30) {
        const mean = xs.reduce((a, x) => a + x, 0) / xs.length;
        const sd = Math.sqrt(xs.reduce((a, x) => a + (x - mean) * (x - mean), 0) / (xs.length - 1));
        const mins = Math.round((now - basisHist[0][0]) / 60000);
        html += `<div>Last ${mins || '<1'} min: avg ${signed(mean, 3)}, range ${signed(Math.min(...xs), 3)} to ${signed(Math.max(...xs), 3)}` +
          (sd > 0 ? ` · now ${((b.premium - mean) / sd).toFixed(1)} sd from avg` : '') + '</div>';
      } else {
        html += '<div class="muted">Collecting the premium’s recent range…</div>';
      }
      html += '<div class="muted">Perpetual: no expiry, so funding (not shown) keeps it near spot. Set an expiry in Settings for a dated contract.</div>';
    }
    el.innerHTML = html;
  }

  /** Open positions with live P/L, and the last few closed. Rebuilt only when they change, so buttons stay clickable. */
  function renderOpen(now) {
    const list = trades.filter((t) => t.status === 'open' || (t.closedAt && now - t.closedAt < 120000));
    const sig = list.map((t) => t.id + t.status + t.exit).join('|');
    if (sig !== openSig) {
      openSig = sig;
      $('open').innerHTML = list.map((t) => {
        const head = `<span class="${t.side}">${t.side === 'L' ? '▲ LONG' : '▼ SHORT'}</span> ${esc(t.asset)} ${t.size} USDT @ ${px(t.entry)}`;
        if (t.status === 'open') {
          return `<div class="trade">${head} · P/L <span data-live="${t.id}"></span><div class="small muted">stop ${pxl(t.stop)} · target ${pxl(t.target)}</div>` +
            `<div class="row"><button data-close="${t.id}">Close now</button><button data-edit="${t.id}">Edit</button></div></div>`;
        }
        return `<div class="trade">${head} → ${px(t.exit)} (${reasonText[t.reason] || ''}) <b class="${t.pnl < 0 ? 'S' : 'L'}">${money(t.pnl)}</b>` +
          `<div class="small muted">Check the fill at your exchange; Edit to correct it.</div><div class="row"><button data-edit="${t.id}">Edit</button></div></div>`;
      }).join('');
    }
    for (const el of root.querySelectorAll('[data-live]')) {
      const t = trades.find((x) => x.id === +el.dataset.live);
      const p = t && lastPrice(t.asset);
      const pnl = t && p != null ? E.tradePnl({ ...t, exit: p }, now) : null;
      el.textContent = money(pnl);
      el.className = pnl == null ? '' : pnl < 0 ? 'S' : 'L';
    }
  }

  function renderTrades() {
    const s = E.summarize(trades);
    const table = (title, key) => `<table><tr><th>${title}</th><th class="num">Trades</th><th class="num">Win</th><th class="num">P/L</th></tr>` +
      E.groupBy(trades, key).map((g) => `<tr><td>${esc(g.key)}</td><td class="num">${g.summary.n}</td>` +
        `<td class="num">${pct(g.summary.winRate)}</td><td class="num">${money(g.summary.total)}</td></tr>`).join('') + '</table>';
    const list = trades.slice().reverse().slice(0, 300).map((t) => {
      const when = new Date(t.openedAt).toLocaleString();
      const res = t.status === 'open' ? '<span class="notice">open</span>'
        : t.pnl == null ? '<span class="notice">no prices: Edit</span>'
          : `<b class="${t.pnl < 0 ? 'S' : 'L'}">${money(t.pnl)}</b> <span class="muted small">(${reasonText[t.reason] || ''})</span>`;
      return `<div class="trade"><span class="${t.side}">${t.side === 'L' ? '▲ LONG' : '▼ SHORT'}</span> ${esc(t.asset)} ${t.size} USDT · ${res}` +
        `<div class="small muted">${esc(when)} · ${px(t.entry)} → ${px(t.exit)} · ${esc(E.followKey(t))}</div>` +
        `<div class="row"><button data-edit="${t.id}">Edit</button><button data-del="${t.id}" title="Delete">✕</button></div></div>`;
    }).join('');
    const pf = s.profitFactor;
    $('tab-trades').innerHTML =
      `<div><b class="${s.total < 0 ? 'S' : 'L'}">${money(s.total)} USDT</b> over ${s.n} closed trades · win rate ${pct(s.winRate)}` +
      ` · avg ${money(s.mean)} · PF ${pf == null ? '–' : pf === Infinity ? '∞' : pf.toFixed(2)}</div>` +
      `<div class="small muted">${s.wins} won, ${s.n - s.wins} lost or flat · ${s.open} open or missing prices</div>` +
      `<div class="small" style="margin-top:4px">${E.VERDICT_TEXT[s.verdict]}</div>` +
      '<canvas id="eq" width="700" height="180"></canvas>' +
      table('By signal', E.followKey) + table('By side', (t) => (t.side === 'L' ? 'Long' : 'Short')) + table('By asset', (t) => t.asset) +
      '<div class="row"><button id="csv">Export CSV</button><button id="wipe">Delete all</button></div>' +
      (list || '<div class="muted">No trades yet.</div>');
    drawEquity($('eq'), E.equityCurve(trades));
  }

  function drawEquity(cv, pts) {
    const g = cv.getContext('2d');
    const W = cv.width, H = cv.height, pad = 12;
    g.clearRect(0, 0, W, H);
    g.font = '20px sans-serif';
    if (pts.length < 2) {
      g.fillStyle = '#787b86';
      g.fillText('Running P/L appears after 2 closed trades', pad, H / 2);
      return;
    }
    const all = pts.concat(0);
    const lo = Math.min(...all), hi = Math.max(...all);
    const y = (v) => H - pad - ((v - lo) / (hi - lo || 1)) * (H - 2 * pad);
    const x = (i) => pad + (i / (pts.length - 1)) * (W - 2 * pad);
    g.strokeStyle = '#434651';
    g.setLineDash([6, 6]);
    g.beginPath(); g.moveTo(pad, y(0)); g.lineTo(W - pad, y(0)); g.stroke();
    g.setLineDash([]);
    g.strokeStyle = pts[pts.length - 1] >= 0 ? '#26a69a' : '#ef5350';
    g.lineWidth = 3;
    g.beginPath();
    pts.forEach((v, i) => (i ? g.lineTo(x(i), y(v)) : g.moveTo(x(i), y(v))));
    g.stroke();
  }

  // After the extension is reloaded or updated, this copy keeps running in an already-open tab but can no
  // longer reach the extension (chrome.runtime.id becomes undefined). Remove it so a stale panel never lingers.
  function orphaned() {
    try {
      return !(chrome.runtime && chrome.runtime.id);
    } catch {
      return true;
    }
  }

  function loop() {
    if (orphaned() && typeof chrome.runtime !== 'undefined') {
      clearInterval(timer);
      if (host) host.remove();
      return;
    }
    const now = Date.now();
    sampleBasis(now);
    if (btDirty) {
      btDirty = false;
      bt = closed.length ? E.backtest(closed, cfg()) : null;
      dec = closed.length ? decimalsOf(closed) : null;
    }
    if (!ready) return;
    if (view.tab === 'reader' || view.collapsed) renderReader(now);
    if (view.tab === 'trades' && tradesDirty && !view.collapsed) {
      tradesDirty = false;
      renderTrades();
    }
  }

  // Another TradingView tab may change the log too.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.trades) return;
    const next = changes.trades.newValue || [];
    if (JSON.stringify(next) !== JSON.stringify(trades)) {
      trades = next;
      tradesDirty = true;
      openSig = '';
    }
  });

  store.get(['settings', 'trades', 'view'], (got) => {
    settings = { ...DEFAULTS, ...(got.settings || {}) };
    if (settings.rule !== 'best' && !E.SETUPS.some((s) => s.id === settings.rule)) settings.rule = 'best'; // removed setup
    trades = Array.isArray(got.trades) ? got.trades.filter((t) => t && t.side) : [];
    view = { ...view, ...(got.view || {}) };
    btDirty = true;
    const start = () => {
      build();
      ready = true;
    };
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  });
  const timer = setInterval(loop, 250);
})();
