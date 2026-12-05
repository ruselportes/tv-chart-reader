// Runs inside the TradingView page (MAIN world) before TradingView's own code.
// It listens to TradingView's data WebSocket in this tab and forwards the chart's bars and prices to the extension.
// It only reads: it never sends anything to TradingView and never changes a message.
(() => {
  'use strict';
  if (window.__tvcrHooked) return;
  window.__tvcrHooked = true;

  const post = (msg) => window.postMessage(Object.assign({ __tvcr: 1 }, msg), location.origin);
  const syms = new Map();   // "chartSession|sds_sym_1" -> "BINANCE:BTCUSDT.P"
  const series = new Map(); // "chartSession|sds_1"     -> { symId, sym, res, state }
  const watched = new WeakSet();
  const internal = (sym) => /^INTERNAL:/.test(sym); // TradingView's side widgets (e.g. seasonals), not a chart

  /** "FX:EURUSD" or '={"symbol":"FX:EURUSD",...}' (or nested {"symbol":{"symbol":...}}) -> "FX:EURUSD". */
  function symbolOf(spec) {
    if (typeof spec !== 'string') return null;
    if (spec[0] !== '=') return spec;
    try {
      let x = JSON.parse(spec.slice(1)).symbol;
      while (x && typeof x === 'object') x = x.symbol;
      return typeof x === 'string' ? x : null;
    } catch {
      return null;
    }
  }

  /** Splits "~m~12~m~{...}~m~5~m~{...}" into its JSON packets; skips heartbeats ("~h~"). */
  function packets(data) {
    const out = [];
    if (typeof data !== 'string') return out;
    let i = 0;
    while (data.startsWith('~m~', i)) {
      const j = data.indexOf('~m~', i + 3);
      if (j < 0) break;
      const len = parseInt(data.slice(i + 3, j), 10);
      if (!(len >= 0)) break;
      const body = data.substr(j + 3, len);
      i = j + 3 + len;
      if (body.startsWith('~h~')) continue;
      try {
        const o = JSON.parse(body);
        if (o && typeof o.m === 'string' && Array.isArray(o.p)) out.push(o);
      } catch {}
    }
    return out;
  }

  // Outgoing: learn which symbol and timeframe each chart series shows.
  // A series that switches goes 'switching' (old bars may still arrive) -> 'loading' (new history) -> 'ready'.
  function onSend(data) {
    for (const { m, p } of packets(data)) {
      if (m === 'resolve_symbol') {
        const sym = symbolOf(p[2]);
        if (sym) syms.set(p[0] + '|' + p[1], sym);
      } else if (m === 'create_series' || m === 'modify_series') {
        if (typeof p[3] !== 'string') continue;
        const key = p[0] + '|' + p[1];
        const sym = syms.get(p[0] + '|' + p[3]) || null;
        const res = typeof p[4] === 'string' ? p[4] : null;
        series.set(key, { sym, res, state: 'switching' });
        if (sym && !internal(sym)) post({ type: 'series', key, sym, res });
      }
    }
  }

  /** Bars of one series from a timescale_update / du payload: [[time s, open, high, low, close, volume], ...]. */
  function barsOf(obj) {
    const s = obj && obj.s;
    if (!Array.isArray(s)) return [];
    const out = [];
    for (const b of s) {
      const v = b && b.v;
      if (Array.isArray(v) && v.length >= 5 && v.slice(0, 5).every((x) => typeof x === 'number')) out.push(v.slice(0, 6));
    }
    return out;
  }

  // Incoming: chart history ("timescale_update"), chart bar updates ("du") and quotes ("qsd": last price).
  function onMessage(data) {
    const t = Date.now();
    for (const { m, p } of packets(data)) {
      if (m === 'qsd') {
        const q = p[1];
        const lp = q && q.v && q.v.lp;
        const sym = q && symbolOf(q.n);
        if (sym && !internal(sym) && typeof lp === 'number') post({ type: 'tick', src: 'qsd', sym, price: lp, t });
      } else if (m === 'series_loading' || m === 'series_completed') {
        const s = series.get(p[0] + '|' + p[1]);
        if (s) s.state = m === 'series_loading' ? 'loading' : 'ready';
      } else if (m === 'timescale_update' || m === 'du') {
        const cs = p[0];
        const upd = p[1];
        if (!upd || typeof upd !== 'object') continue;
        for (const id of Object.keys(upd)) {
          const key = cs + '|' + id;
          const s = series.get(key);
          if (!s || !s.sym || internal(s.sym)) continue;
          if (s.state === 'switching' || (m === 'du' && s.state !== 'ready')) continue;
          const bars = barsOf(upd[id]);
          if (!bars.length) continue;
          post({ type: 'bars', key, sym: s.sym, res: s.res, bars, t });
          if (m === 'du') post({ type: 'tick', src: 'du', sym: s.sym, price: bars[bars.length - 1][4], t });
        }
      }
    }
  }

  function isTv(ws) {
    try {
      return /(^|\.)tradingview\.com$/.test(new URL(ws.url).hostname);
    } catch {
      return false;
    }
  }

  function watch(ws) {
    if (watched.has(ws)) return;
    watched.add(ws);
    if (!isTv(ws)) return;
    ws.addEventListener('message', (e) => {
      try { onMessage(e.data); } catch {}
    });
    post({ type: 'socket' });
  }

  const Native = window.WebSocket;
  const nativeSend = Native.prototype.send;
  Native.prototype.send = function (data) {
    try {
      watch(this); // also catches a socket opened before this hook ran
      if (isTv(this)) onSend(data);
    } catch {}
    return nativeSend.apply(this, arguments);
  };
  window.WebSocket = new Proxy(Native, {
    construct(target, args, newTarget) {
      const ws = Reflect.construct(target, args, newTarget);
      try { watch(ws); } catch {}
      return ws;
    },
  });
})();
