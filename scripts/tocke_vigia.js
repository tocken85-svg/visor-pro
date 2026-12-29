// tocke_vigia.js · Vigía 24/7 Futuros v13: TOCKE FRACTAL (Majin Vegeta)
// Universo exclusivo: BTCUSDT, ETHUSDT, SOLUSDT · Node 20/22 nativo (sin dependencias)
// Auditoría v11: Vela cerrada anti-repintado, SL/TP por escala desde entry medio, RVOL, EMA 200 (-12 pts),
//                filtro correlación BTC para ETH/SOL, Sup 1W en Swing, y Bot Spot diario sobre vela cerrada.
const fs = require('fs');
const path = require('path');

// === CONFIGURACIÓN PRINCIPAL (EXCLUSIVAMENTE BTC, ETH, SOL) ===
const CONFIG = {
  symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],

  // BOT 1: TOCKE FRACTAL v11 (Majin Vegeta - Apalancado / Intradía-Swing)
  fractals: [
    {
      key: 'swing',
      name: '🏔️ SWING / SEMANAL (1D → 4h)',
      enabled: false,
      supTf: '1w',
      masterTf: '1d',
      trigTf: '4h',
      volTf: '1h',
      rsi1Tf: '15m',
      rsi2Tf: '30m',
      useSup: true,
      d1Mode: 'trend',
      dirFilter: 'both',
      minScore: 60,
      adxMin: 0,
      minRvol: 0.70,
      rsiMaxLong: 55,
      slMult: 1.8,
      tpMult: 3.6,
      minSlPct: 0.012,
      maxSlPct: 0.045,
      maxTpPct: 0.090,
      useBe: false,
      beMult: 1.0
    },
    {
      key: 'intraday',
      name: '⚡ 2 DÍAS / INTRADÍA (4h → 1h)',
      enabled: false,
      supTf: '1d',
      masterTf: '4h',
      trigTf: '1h',
      volTf: '15m',
      rsi1Tf: '5m',
      rsi2Tf: '15m',
      useSup: true,
      d1Mode: 'trend',
      dirFilter: 'both',
      minScore: 55,
      adxMin: 0,
      minRvol: 0.70,
      rsiMaxLong: 55,
      slMult: 1.5,
      tpMult: 3.0,
      minSlPct: 0.008,
      maxSlPct: 0.025,
      maxTpPct: 0.055,
      useBe: true,
      beMult: 1.0
    },
    {
      key: 'h2_m45',
      name: '📐 2H → 30M (MAJIN)',
      enabled: true,
      supTf: '4h',
      masterTf: '2h',
      trigTf: '30m',
      volTf: '5m',
      rsi1Tf: '5m',
      rsi2Tf: '15m',
      useSup: true,
      d1Mode: 'cross',
      dirFilter: 'both',
      minScore: 55,
      adxMin: 18,
      minRvol: 0.70,
      rsiMaxLong: 55,
      slMult: 2.0,
      tpMult: 2.5,
      minSlPct: 0.006,
      maxSlPct: 0.025,
      maxTpPct: 0.055,
      useBe: true,
      beMult: 1.0
    },
    {
      key: 'daytrade',
      name: '🎯 DAYTRADING (1h → 15m)',
      enabled: false,
      supTf: '4h',
      masterTf: '1h',
      trigTf: '15m',
      volTf: '5m',
      rsi1Tf: '1m',
      rsi2Tf: '5m',
      useSup: true,
      d1Mode: 'trend',
      dirFilter: 'both',
      minScore: 55,
      adxMin: 0,
      minRvol: 0.70,
      rsiMaxLong: 55,
      slMult: 1.5,
      tpMult: 3.0,
      minSlPct: 0.005,
      maxSlPct: 0.015,
      maxTpPct: 0.032,
      useBe: true,
      beMult: 1.0
    }
  ],

  // Historial visual de señales enviadas (para pintar y auditar TP/SL en el visor)
  historyFile: process.env.HISTORY_FILE || 'data/tocke_signals_history.json',
  maxHistoryItems: 50,

  ema200Penalty: 6,
  minLev: 2,
  maxLev: 5,
  targetRiskPerTradePct: 6.0,

  snapshotFile: process.env.SNAPSHOT_FILE || 'data/market_snapshot.json',
  writeSnapshot: (process.env.WRITE_SNAPSHOT || 'true') !== 'false'
};

const TG_TOKEN = (process.env.TG_BOT_TOKEN || '').trim();
const TG_CHAT = (process.env.TG_CHAT_ID || '').trim();
const STATE_FILE = process.env.STATE_FILE || 'tocke_state.json';
const DIAG_SKIP = (process.env.DIAG_SKIP || 'true') !== 'false';
const FORCE_TEST_TG = process.env.FORCE_TEST_TG === '1';

function getTodayES() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

const klineCache = new Map();

function aggBotCandles(candles, stepMs) {
  const out = [];
  let cur = null;
  for (const c of candles) {
    const b = Math.floor(c.t / stepMs) * stepMs;
    if (!cur || cur.t !== b) {
      cur = { t: b, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 0 };
      out.push(cur);
    } else {
      cur.h = Math.max(cur.h, c.h);
      cur.l = Math.min(cur.l, c.l);
      cur.c = c.c;
      cur.v += c.v || 0;
    }
  }
  return out;
}

async function fetchKlines(symbol, interval, limit = 160) {
  const key = `${symbol}_${interval}_${limit}`;
  if (klineCache.has(key)) return klineCache.get(key);
  const apiInterval = interval === '45m' ? '15m' : interval === '90m' ? '30m' : interval;
  const apiLimit = (interval === '45m' || interval === '90m') ? Math.min(1000, limit * 3) : limit;
  const urls = [
    `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${apiInterval}&limit=${apiLimit}`,
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${apiInterval}&limit=${apiLimit}`
  ];
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(12000) });
      if (!r.ok) continue;
      const arr = await r.json();
      if (Array.isArray(arr) && arr.length) {
        const parsed = arr.map((k) => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
        const finalParsed =
          interval === '45m' ? aggBotCandles(parsed, 45 * 60000) :
          interval === '90m' ? aggBotCandles(parsed, 90 * 60000) : parsed;
        klineCache.set(key, finalParsed);
        return finalParsed;
      }
    } catch (_) {}
  }
  throw new Error(`Sin velas ${interval} para ${symbol}`);
}

function calcSMA(vals, len) {
  const out = new Array(vals.length).fill(null);
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    sum += vals[i];
    if (i >= len) sum -= vals[i - len];
    if (i >= len - 1) out[i] = sum / len;
  }
  return out;
}

function calcEMA(vals, len) {
  const out = new Array(vals.length).fill(null);
  const k = 2 / (len + 1);
  let ema = null;
  for (let i = 0; i < vals.length; i++) {
    if (vals[i] == null) continue;
    ema = ema == null ? vals[i] : vals[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function calcMacdHist(candles) {
  const closes = candles.map((c) => c.c);
  const fast = calcEMA(closes, 12);
  const slow = calcEMA(closes, 26);
  const macd = closes.map((_, i) => (fast[i] != null && slow[i] != null ? fast[i] - slow[i] : null));
  const sig = calcEMA(macd, 9);
  return macd.map((v, i) => (v != null && sig[i] != null ? v - sig[i] : null));
}

function calcRVOL(candles, idx, len = 20) {
  if (!Array.isArray(candles) || idx < len || idx >= candles.length) return null;
  let sum = 0;
  for (let i = idx - len; i < idx; i++) sum += candles[i].v || 0;
  const avg = sum / len;
  if (avg <= 0) return null;
  return (candles[idx].v || 0) / avg;
}

function calcRSI(closes, len = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= len) return out;
  let avgG = 0, avgL = 0;
  for (let i = 1; i <= len; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) avgG += d; else avgL -= d;
  }
  avgG /= len; avgL /= len;
  out[len] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = len + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (len - 1) + (d > 0 ? d : 0)) / len;
    avgL = (avgL * (len - 1) + (d < 0 ? -d : 0)) / len;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

function detectRecentRsiDiv(candles, dir, lookback = 18, endIdx = null) {
  if (!Array.isArray(candles) || candles.length < 18) return null;
  const lastIdx = endIdx != null ? Math.min(endIdx, candles.length - 1) : candles.length - 1;
  const rsi = calcRSI(candles.map((c) => c.c), 14);
  const start = Math.max(10, lastIdx - lookback + 1);
  if (dir === 'short') {
    let best = null;
    for (let i = start; i <= lastIdx; i++) {
      if (rsi[i] == null || rsi[i] < 52) continue;
      for (let j = Math.max(5, i - 16); j < i - 2; j++) {
        if (rsi[j] == null) continue;
        if (candles[i].h > candles[j].h * 1.0005 && rsi[i] < rsi[j] - 1.5) {
          best = { type: 'bear', age: lastIdx - i, rDiff: rsi[i] - rsi[j] };
        }
      }
    }
    return best;
  }
  let best = null;
  for (let i = start; i <= lastIdx; i++) {
    if (rsi[i] == null || rsi[i] > 48) continue;
    for (let j = Math.max(5, i - 16); j < i - 2; j++) {
      if (rsi[j] == null) continue;
      if (candles[i].l < candles[j].l * 0.9995 && rsi[i] > rsi[j] + 1.5) {
        best = { type: 'bull', age: lastIdx - i, rDiff: rsi[i] - rsi[j] };
      }
    }
  }
  return best;
}

function calcATR(candles, len = 14) {
  const out = new Array(candles.length).fill(null);
  if (candles.length <= len) return out;
  let sum = 0;
  for (let i = 1; i < candles.length; i++) {
    const tr = Math.max(
      candles[i].h - candles[i].l,
      Math.abs(candles[i].h - candles[i - 1].c),
      Math.abs(candles[i].l - candles[i - 1].c)
    );
    if (i <= len) {
      sum += tr;
      if (i === len) out[i] = sum / len;
    } else {
      out[i] = (out[i - 1] * (len - 1) + tr) / len;
    }
  }
  return out;
}

function calcADX(candles, len = 14) {
  const n = candles.length;
  const adx = new Array(n).fill(null);
  if (n < len * 2 + 2) return adx;
  const tr = new Array(n).fill(0), pdm = new Array(n).fill(0), mdm = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const h = candles[i].h, l = candles[i].l, pc = candles[i - 1].c;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    const up = h - candles[i - 1].h, dn = candles[i - 1].l - l;
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }
  let sTr = 0, sPdm = 0, sMdm = 0;
  for (let i = 1; i <= len; i++) { sTr += tr[i]; sPdm += pdm[i]; sMdm += mdm[i]; }
  const dx = new Array(n).fill(0);
  for (let i = len; i < n; i++) {
    if (i > len) {
      sTr = sTr - sTr / len + tr[i];
      sPdm = sPdm - sPdm / len + pdm[i];
      sMdm = sMdm - sMdm / len + mdm[i];
    }
    const pdi = sTr > 0 ? (100 * sPdm) / sTr : 0;
    const mdi = sTr > 0 ? (100 * sMdm) / sTr : 0;
    dx[i] = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
  }
  let prev = dx.slice(len, len * 2).reduce((a, b) => a + b, 0) / len;
  adx[len * 2 - 1] = prev;
  for (let i = len * 2; i < n; i++) {
    prev = (prev * (len - 1) + dx[i]) / len;
    adx[i] = prev;
  }
  return adx;
}

function calcADXDMI(candles, len = 14) {
  const n = candles.length;
  const adx = new Array(n).fill(null);
  const pdi = new Array(n).fill(null);
  const mdi = new Array(n).fill(null);
  if (n < len * 2 + 2) return { adx, pdi, mdi };
  const tr = new Array(n).fill(0), pdm = new Array(n).fill(0), mdm = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const h = candles[i].h, l = candles[i].l, pc = candles[i - 1].c;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    const up = h - candles[i - 1].h, dn = candles[i - 1].l - l;
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }
  let sTr = 0, sPdm = 0, sMdm = 0;
  for (let i = 1; i <= len; i++) { sTr += tr[i]; sPdm += pdm[i]; sMdm += mdm[i]; }
  const dx = new Array(n).fill(0);
  for (let i = len; i < n; i++) {
    if (i > len) {
      sTr = sTr - sTr / len + tr[i];
      sPdm = sPdm - sPdm / len + pdm[i];
      sMdm = sMdm - sMdm / len + mdm[i];
    }
    const p = sTr > 0 ? (100 * sPdm) / sTr : 0;
    const m = sTr > 0 ? (100 * sMdm) / sTr : 0;
    pdi[i] = p;
    mdi[i] = m;
    dx[i] = p + m > 0 ? (100 * Math.abs(p - m)) / (p + m) : 0;
  }
  let prev = dx.slice(len, len * 2).reduce((a, b) => a + b, 0) / len;
  adx[len * 2 - 1] = prev;
  for (let i = len * 2; i < n; i++) {
    prev = (prev * (len - 1) + dx[i]) / len;
    adx[i] = prev;
  }
  return { adx, pdi, mdi };
}

function calcInSilicoSignals(candles, leleLen = 40, leleBars = 10) {
  const n = candles.length;
  const signals = new Array(n).fill(null);
  let bIndex = 0;
  let sIndex = 0;
  for (let i = 4; i < n; i++) {
    if (candles[i].c > candles[i - 4].c) bIndex++;
    if (candles[i].c < candles[i - 4].c) sIndex++;
    let hi = -Infinity, lo = Infinity;
    const from = Math.max(0, i - leleLen + 1);
    for (let j = from; j <= i; j++) {
      if (candles[j].h > hi) hi = candles[j].h;
      if (candles[j].l < lo) lo = candles[j].l;
    }
    if (bIndex >= leleBars && candles[i].c < candles[i].o && candles[i].h >= hi) {
      signals[i] = 'down';
      bIndex = 0;
    } else if (sIndex >= leleBars && candles[i].c > candles[i].o && candles[i].l <= lo) {
      signals[i] = 'up';
      sIndex = 0;
    }
  }
  return signals;
}

function calcBitmanVol(candles, bbLen = 20, rankLen = 100, smooth = 3) {
  const n = candles.length;
  const bbw = new Array(n).fill(null);
  for (let i = bbLen - 1; i < n; i++) {
    let sum = 0;
    for (let j = i - bbLen + 1; j <= i; j++) sum += candles[j].c;
    const mean = sum / bbLen;
    let sq = 0;
    for (let j = i - bbLen + 1; j <= i; j++) sq += (candles[j].c - mean) ** 2;
    const sd = Math.sqrt(sq / bbLen);
    bbw[i] = mean > 0 ? ((4 * sd) / mean) * 100 : 0;
  }
  const raw = new Array(n).fill(null);
  for (let i = bbLen - 1; i < n; i++) {
    const from = Math.max(bbLen - 1, i - rankLen + 1);
    let lo = Infinity, hi = -Infinity;
    for (let j = from; j <= i; j++) {
      if (bbw[j] != null) { if (bbw[j] < lo) lo = bbw[j]; if (bbw[j] > hi) hi = bbw[j]; }
    }
    raw[i] = hi > lo ? ((bbw[i] - lo) / (hi - lo)) * 100 : 50;
  }
  return calcEMA(raw, smooth);
}

function evalMasterAt(hist, i, d1Mode = 'cross') {
  if (i < 15 || hist[i] == null || hist[i - 1] == null || hist[i - 2] == null) {
    return { gateOpen: false, dir: 'neutral', score: 0, badge: 'SIN DATOS' };
  }
  const h0 = hist[i], h1 = hist[i - 1], h2 = hist[i - 2];
  let maxAbs = 0;
  for (let k = Math.max(0, i - 14); k <= i; k++) if (hist[k] != null) maxAbs = Math.max(maxAbs, Math.abs(hist[k]));
  const nearZero = maxAbs > 0 ? Math.abs(h0) <= maxAbs * 0.38 : false;

  let recentCross = null;
  for (let k = i; k >= Math.max(1, i - 5); k--) {
    if (hist[k] != null && hist[k - 1] != null) {
      if (hist[k] > 0 && hist[k - 1] <= 0) { recentCross = 'long'; break; }
      if (hist[k] < 0 && hist[k - 1] >= 0) { recentCross = 'short'; break; }
    }
  }
  if (recentCross === 'long' && h0 > 0) return { gateOpen: true, dir: 'long', score: 40, badge: '🟢 BOLA VERDE' };
  if (recentCross === 'short' && h0 < 0) return { gateOpen: true, dir: 'short', score: 40, badge: '🔴 BOLA ROJA' };
  if (h0 <= 0 && h0 > h1 && h1 > h2 && nearZero) return { gateOpen: true, dir: 'long', score: 34, badge: '🟢 CRUCE INMINENTE' };
  if (h0 >= 0 && h0 < h1 && h1 < h2 && nearZero) return { gateOpen: true, dir: 'short', score: 34, badge: '🔴 CRUCE INMINENTE' };
  if (d1Mode === 'trend') {
    if (h0 > 0) return { gateOpen: true, dir: 'long', score: h0 >= h1 ? 30 : 24, badge: h0 >= h1 ? '🟢 TENDENCIA+' : '🟢 TENDENCIA (pausa)' };
    if (h0 < 0) return { gateOpen: true, dir: 'short', score: h0 <= h1 ? 30 : 24, badge: h0 <= h1 ? '🔴 TENDENCIA-' : '🔴 TENDENCIA (pausa)' };
  }
  return { gateOpen: false, dir: h0 >= 0 ? 'long' : 'short', score: 0, badge: '⚪ SIN CRUCE' };
}

function evalSuperiorGate(hist, dir, supTf) {
  const n = hist.length;
  const h0 = n > 1 ? hist[n - 2] : (n > 0 ? hist[n - 1] : null);
  const h1 = n > 2 ? hist[n - 3] : null;
  const h2 = n > 3 ? hist[n - 4] : null;
  let maxAbs = 0;
  for (let k = Math.max(0, n - 17); k < n - 1; k++) {
    if (hist[k] != null) maxAbs = Math.max(maxAbs, Math.abs(hist[k]));
  }
  const nearZero = maxAbs > 0 && h0 != null ? Math.abs(h0) <= maxAbs * 0.55 : false;
  const approaching =
    (dir === 'long' && h0 != null && h1 != null &&
      ((h0 <= 0 && h0 > h1) || (h0 > 0 && h1 <= 0) || (h2 != null && h0 <= 0 && h0 >= h1 && h1 > h2 && nearZero))) ||
    (dir === 'short' && h0 != null && h1 != null &&
      ((h0 >= 0 && h0 < h1) || (h0 < 0 && h1 >= 0) || (h2 != null && h0 >= 0 && h0 <= h1 && h1 < h2 && nearZero)));

  const supDir = h0 != null && h0 >= 0 ? 'long' : 'short';
  if (supDir === dir) {
    return { allowed: true, mult: 1.0, note: `${supTf.toUpperCase()} ✓ a favor` };
  }
  if (approaching) {
    const crossed = (dir === 'long' && h0 > 0) || (dir === 'short' && h0 < 0);
    return {
      allowed: true,
      mult: crossed ? 0.85 : 0.65,
      note: `⏳ ${supTf.toUpperCase()} a punto de cruzar`
    };
  }
  return { allowed: true, mult: 0.72, note: `⚠️ CONTRA ${supTf.toUpperCase()} (suave)` };
}

function evalTrigAt(hist, i, masterDir) {
  if (i < 5 || hist[i] == null || hist[i - 1] == null || hist[i - 2] == null) {
    return { ready: false, score: 0, badge: 'SIN DATOS' };
  }
  const h0 = hist[i], h1 = hist[i - 1], h2 = hist[i - 2];
  if (masterDir === 'long') {
    if (h0 > 0 && h1 <= 0) return { ready: true, score: 35, badge: 'LONG ✓ ROJO→VERDE' };
    if (h0 > 0 && h0 > h1 && h1 < h2) return { ready: true, score: 32, badge: 'LONG ✓ RE-GIRO' };
    if (h0 > h1 && h1 > h2) return { ready: true, score: 26, badge: 'LONG ✓ IMPULSO+' };
    return { ready: false, score: 0, badge: 'ESPERAR GIRO' };
  }
  if (h0 < 0 && h1 >= 0) return { ready: true, score: 35, badge: 'SHORT ✓ VERDE→ROJO' };
  if (h0 < 0 && h0 < h1 && h1 > h2) return { ready: true, score: 32, badge: 'SHORT ✓ RE-GIRO' };
  if (h0 < h1 && h1 < h2) return { ready: true, score: 26, badge: 'SHORT ✓ IMPULSO-' };
  return { ready: false, score: 0, badge: 'ESPERAR GIRO' };
}

function evalRsiSoft(rsiVal, dir, maxLong = 55) {
  if (rsiVal == null || !isFinite(rsiVal)) return 8;
  const minShort = 100 - maxLong;
  if (dir === 'long') {
    if (rsiVal <= 42) return 15;
    if (rsiVal <= maxLong) return 11;
    if (rsiVal <= 68) return 6;
    return 0;
  }
  if (rsiVal >= 58) return 15;
  if (rsiVal >= minShort) return 11;
  if (rsiVal >= 32) return 6;
  return 0;
}

function evalBitmanSoft(bv0, bv1) {
  if (bv0 == null || !isFinite(bv0)) return 6;
  const rising = bv1 != null && bv0 > bv1;
  if (bv0 <= 50 && rising) return 10;
  if (bv0 >= 70 && rising) return 9;
  if (bv0 <= 65) return 8;
  return 6;
}

function fmtPrice(p) {
  return p >= 1000 ? p.toFixed(2) : p >= 1 ? p.toFixed(3) : p.toFixed(5);
}

function suggestLeverage(slDistPct) {
  if (!slDistPct || slDistPct <= 0) return CONFIG.minLev;
  const raw = Math.floor(CONFIG.targetRiskPerTradePct / slDistPct);
  return Math.max(CONFIG.minLev, Math.min(CONFIG.maxLev, raw));
}

function formatTimeES() {
  return new Date().toLocaleString('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
  });
}

async function sendTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT) {
    console.log('[DIAG] tgSkip missing creds', { hasToken: Boolean(TG_TOKEN), hasChat: Boolean(TG_CHAT) });
    return false;
  }
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text }),
      signal: AbortSignal.timeout(12000)
    });
    const j = await r.json().catch(() => ({}));
    console.log('[DIAG] tgResp', { status: r.status, ok: Boolean(r.ok && j.ok), description: j.description || '' });
    if (!r.ok || !j.ok) {
      console.error('Error Telegram:', j.description || r.status);
      return false;
    }
    return true;
  } catch (e) {
    console.error('[DIAG] tgErr', e.message);
    return false;
  }
}

async function computeBtcMarketRegime() {
  try {
    const [c4h, c1h] = await Promise.all([
      fetchKlines('BTCUSDT', '4h', 120),
      fetchKlines('BTCUSDT', '1h', 120)
    ]);
    const h4 = calcMacdHist(c4h);
    const h1 = calcMacdHist(c1h);
    const v4 = h4[h4.length - 2];
    const v1 = h1[h1.length - 2];
    const d4 = v4 != null ? (v4 >= 0 ? 'long' : 'short') : 'neutral';
    const d1 = v1 != null ? (v1 >= 0 ? 'long' : 'short') : 'neutral';
    const strongBias = d4 === d1 ? d4 : 'mixed';
    return { d4, d1, strongBias };
  } catch (_) {
    return { d4: 'neutral', d1: 'neutral', strongBias: 'mixed' };
  }
}

(async () => {
  console.log('[DIAG] tgEnv', {
    hasToken: Boolean(TG_TOKEN),
    tokenLen: TG_TOKEN.length,
    hasChat: Boolean(TG_CHAT),
    chatId: TG_CHAT,
    forceTest: FORCE_TEST_TG,
    stateFile: STATE_FILE,
    symbols: CONFIG.symbols
  });

  if (FORCE_TEST_TG) {
    const ok = await sendTelegram(`🧪 Test TOCKE FUTUROS v13 (Majin) · ${formatTimeES()}`);
    console.log('[DIAG] forceTestResult', ok);
    return;
  }

  let sentMap = {};
  try { sentMap = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) {}
  let changed = false;

  const diagStats = { checked: 0, sent: 0, skipped: {} };
  const diagSkip = (reason, sym, frKey, extra = '') => {
    diagStats.skipped[reason] = (diagStats.skipped[reason] || 0) + 1;
    if (DIAG_SKIP) console.log(`[DIAG] skip ${sym} [${frKey}] reason=${reason} ${extra}`.trim());
  };

  // Cargar configuración remota opcional guardada desde el Majin (GitHub API)
  let remoteCfg = null;
  try {
    const rCfgPath = path.resolve('data/tocke_remote_cfg.json');
    if (fs.existsSync(rCfgPath)) {
      remoteCfg = JSON.parse(fs.readFileSync(rCfgPath, 'utf8'));
    }
  } catch (_) {}

  if (remoteCfg && remoteCfg.fractalMode) {
    const mode = String(remoteCfg.fractalMode);
    const mapModeToKey = { swing: 'swing', intraday: 'intraday', h2_m45: 'h2_m45', daytrade: 'daytrade' };
    const targetKey = mapModeToKey[mode] || 'swing';
    CONFIG.fractals.forEach((f) => {
      if (remoteCfg.onlySelectedScale === true) {
        f.enabled = (f.key === targetKey);
      } else if (f.key === targetKey) {
        f.enabled = true;
      }
      if (typeof remoteCfg.useSup === 'boolean' && f.key === targetKey) {
        f.useSup = remoteCfg.useSup;
      }
      if (f.key === targetKey) {
        if (remoteCfg.d1Mode) f.d1Mode = String(remoteCfg.d1Mode);
        if (remoteCfg.dirFilter) f.dirFilter = String(remoteCfg.dirFilter);
        if (typeof remoteCfg.minScore === 'number' && isFinite(remoteCfg.minScore)) f.minScore = remoteCfg.minScore;
        if (typeof remoteCfg.rsiMaxLong === 'number' && isFinite(remoteCfg.rsiMaxLong)) f.rsiMaxLong = remoteCfg.rsiMaxLong;
        if (typeof remoteCfg.slMult === 'number' && isFinite(remoteCfg.slMult)) f.slMult = remoteCfg.slMult;
        if (typeof remoteCfg.tpMult === 'number' && isFinite(remoteCfg.tpMult)) f.tpMult = remoteCfg.tpMult;
        if (typeof remoteCfg.useBe === 'boolean') f.useBe = remoteCfg.useBe;
        if (typeof remoteCfg.beMult === 'number' && isFinite(remoteCfg.beMult)) f.beMult = remoteCfg.beMult;
        if (typeof remoteCfg.adxMin === 'number' && isFinite(remoteCfg.adxMin)) f.adxMin = remoteCfg.adxMin;
        if (typeof remoteCfg.leverage === 'number' && isFinite(remoteCfg.leverage)) f.leverage = Math.max(1, Math.min(20, Math.round(remoteCfg.leverage)));
        if (remoteCfg.confirm3) f.confirm3 = String(remoteCfg.confirm3);
        if (typeof remoteCfg.counterOn === 'boolean') f.counterOn = remoteCfg.counterOn;
        if (typeof remoteCfg.counterRsi === 'number' && isFinite(remoteCfg.counterRsi)) f.counterRsi = remoteCfg.counterRsi;
      }
    });
    console.log('[DIAG] remoteCfg applied', {
      fractalMode: mode,
      targetKey,
      onlySelectedScale: Boolean(remoteCfg.onlySelectedScale),
      useSup: remoteCfg.useSup,
      updatedAt: remoteCfg.updatedAt || null
    });
  }

  const activeFractals = CONFIG.fractals.filter((f) => f.enabled);
  const snapshotSymbols = {};
  const todayES = getTodayES();
  const histPath = path.resolve(CONFIG.historyFile);
  let signalsHistory = [];
  try {
    const parsedHist = JSON.parse(fs.readFileSync(histPath, 'utf8'));
    if (Array.isArray(parsedHist)) signalsHistory = parsedHist;
  } catch (_) {}
  let historyChanged = false;

  // Régimen BTC (4h + 1h cerrado) para filtrar entradas contracorriente en ETH y SOL
  const btcRegime = await computeBtcMarketRegime();
  console.log('[DIAG] btcRegime', btcRegime);

  for (const sym of CONFIG.symbols) {
    const tfSummary = {};

    for (const fr of activeFractals) {
      diagStats.checked++;
      try {
        const reqs = [
          fetchKlines(sym, fr.masterTf, 120),
          fetchKlines(sym, fr.trigTf, 240), // 240 velas para EMA 200 real
          fetchKlines(sym, fr.volTf, 160),
          fetchKlines(sym, fr.rsi2Tf, 100),
          fetchKlines(sym, fr.rsi1Tf, 100)
        ];
        if (fr.supTf && fr.useSup) reqs.push(fetchKlines(sym, fr.supTf, 120));
        const resArr = await Promise.all(reqs);
        const [cMaster, cTrig, cVol, cRsi2, cRsi1] = resArr;
        const cSup = fr.supTf && fr.useSup ? resArr[5] : null;

        const trigIdx = Math.max(0, cTrig.length - 2); // Vela CERRADA (anti-repintado)
        const spot = cRsi1[cRsi1.length - 1].c;
        const mMaster = calcMacdHist(cMaster);
        let d1 = evalMasterAt(mMaster, Math.max(0, mMaster.length - 2), fr.d1Mode);

        if (!fr.supTf && !fr.useSup) {
          const mTrigPre = calcMacdHist(cTrig);
          const hT = mTrigPre[trigIdx] || 0;
          d1 = { gateOpen: true, dir: hT >= 0 ? 'long' : 'short', score: 35, badge: '🔓 1D LIBRE' };
        }
        if (!d1.gateOpen) { diagSkip('d1_gate', sym, fr.key, d1.badge); continue; }
        if (fr.dirFilter === 'long' && d1.dir !== 'long') { diagSkip('dir_filter', sym, fr.key, `only_long d1=${d1.dir}`); continue; }
        if (fr.dirFilter === 'short' && d1.dir !== 'short') { diagSkip('dir_filter', sym, fr.key, `only_short d1=${d1.dir}`); continue; }

        // Correlación BTC suave: penaliza -8 pts en vez de bloquear ETH/SOL en retrocesos
        let btcCorrPenalty = 0;
        if (sym !== 'BTCUSDT' && btcRegime.strongBias !== 'mixed' && btcRegime.strongBias !== 'neutral' && btcRegime.strongBias !== d1.dir) {
          btcCorrPenalty = 8;
        }

        let supNote = 'OFF';
        let supMult = 1.0;
        if (cSup) {
          const supGate = evalSuperiorGate(calcMacdHist(cSup), d1.dir, fr.supTf);
          if (!supGate.allowed) { diagSkip('sup_gate', sym, fr.key, supGate.note); continue; }
          supNote = supGate.note;
          supMult = supGate.mult;
        }

        const adxArr = calcADX(cTrig, 14);
        const adxVal = adxArr[trigIdx];
        if (fr.adxMin > 0 && (adxVal == null || adxVal < fr.adxMin)) {
          diagSkip('adx_min', sym, fr.key, `adx=${adxVal != null ? adxVal.toFixed(1) : 'null'} < ${fr.adxMin}`);
          continue;
        }
        const adxAdj = adxVal == null ? 0 : (adxVal >= 20 ? 5 : (adxVal < 12 ? -5 : 0));

        const mTrig = calcMacdHist(cTrig);
        const p1 = evalTrigAt(mTrig, trigIdx, d1.dir);
        if (!p1.ready) { diagSkip('trig_macd', sym, fr.key, p1.badge); continue; }

        // RVOL informativo (no bloquea señales si hay cruce válido)
        const rvol = calcRVOL(cTrig, trigIdx, 20);
        const rvolBonus = (rvol != null && rvol >= 1.15) ? 4 : 0;

        // Penalización suave EMA 200 (-12 pts si va contra estructura EMA 200 en gatillo)
        const ema200Trig = calcEMA(cTrig.map((c) => c.c), 200)[trigIdx];
        let emaPenalty = 0;
        let emaNote = 'EMA200 ✓';
        if (ema200Trig != null) {
          if (d1.dir === 'long' && spot < ema200Trig) {
            emaPenalty = CONFIG.ema200Penalty;
            emaNote = `⚠️ Bajo EMA200 (-${emaPenalty})`;
          } else if (d1.dir === 'short' && spot > ema200Trig) {
            emaPenalty = CONFIG.ema200Penalty;
            emaNote = `⚠️ Sobre EMA200 (-${emaPenalty})`;
          }
        }

        const r1 = calcRSI(cRsi1.map((c) => c.c), 14).slice(-2, -1)[0];
        const r2 = calcRSI(cRsi2.map((c) => c.c), 14).slice(-2, -1)[0];
        const rsiRef = r1 != null && r2 != null ? (r1 + r2) / 2 : (r1 ?? r2);
        const div = detectRecentRsiDiv(cRsi1, d1.dir, 18, Math.max(0, cRsi1.length - 2));
        const divBonus = div ? (div.age <= 4 ? 6 : 3) : 0;
        const effRsiMax = fr.counterOn ? (fr.counterRsi || 68) : fr.rsiMaxLong;
        if (fr.counterOn && d1.dir === 'long' && rsiRef != null && rsiRef > effRsiMax) {
          diagSkip('counter_rsi_block', sym, fr.key, `rsi=${rsiRef.toFixed(1)} > ${effRsiMax}`);
          continue;
        }
        const p2 = Math.min(21, evalRsiSoft(rsiRef, d1.dir, effRsiMax) + divBonus);

        const c3Mode = fr.confirm3 || 'bitman';
        let p3Series = calcBitmanVol(cVol);
        if (c3Mode === 'squeeze' && cVol.length >= 20) {
          const atrV = calcATR(cVol, 14);
          p3Series = cVol.map((c, idx) => {
            if (idx < 19) return 50;
            let s = 0; for (let k = idx - 19; k <= idx; k++) s += cVol[k].c;
            const sma = s / 20;
            return Math.max(0, Math.min(100, 100 - (Math.abs(c.c - sma) / (atrV[idx] || 1)) * 28));
          });
        } else if (c3Mode === 'konkorde' && cVol.length >= 14) {
          const rsiV = calcRSI(cVol.map((c) => c.c), 14);
          p3Series = cVol.map((c, idx) => {
            const rng = (c.h - c.l) || 0.0001;
            const mfm = ((c.c - c.l) - (c.h - c.c)) / rng;
            return Math.max(0, Math.min(100, 50 + mfm * 40 + ((rsiV[idx] || 50) - 50) * 0.25));
          });
        } else if (c3Mode === 'chop' && adxVal != null) {
          const vChop = Math.max(0, Math.min(100, 100 - adxVal * 1.5));
          p3Series = cVol.map(() => vChop);
        }
        const p3 = evalBitmanSoft(p3Series[p3Series.length - 2], p3Series[p3Series.length - 3]);

        const rawScore = Math.round(d1.score * supMult) + p1.score + p2 + p3 - emaPenalty - btcCorrPenalty;
        const score = Math.max(0, Math.min(100, rawScore + rvolBonus + adxAdj));

        tfSummary[fr.key] = {
          spot, dir: d1.dir, score, supNote, emaNote,
          rvol: rvol != null ? Number(rvol.toFixed(2)) : null,
          adx: adxVal != null ? Number(adxVal.toFixed(1)) : null,
          rsiDiv: div ? `${div.type}_${div.age}b` : null
        };
        if (score < fr.minScore) { diagSkip('min_score', sym, fr.key, `score=${score} min=${fr.minScore} ${emaNote}`); continue; }

        const trigTs = cTrig[trigIdx].t;
        const dedupKey = `${sym}_${fr.key}_${d1.dir}_${trigTs}`;
        if (sentMap[dedupKey]) { diagSkip('dedup', sym, fr.key, dedupKey); continue; }

        // SL/TP proporcionales a la escala y coherentes desde entry medio
        const atrArr = calcATR(cTrig, 14);
        const atr = atrArr[trigIdx] || spot * 0.012;
        const capDist = Math.min(atr * 1.1, spot * (fr.maxSlPct * 0.45));
        const entry1 = d1.dir === 'long'
          ? Math.max(spot * 0.9985, spot - capDist * 0.35)
          : Math.min(spot * 1.0015, spot + capDist * 0.35);
        const entry2 = d1.dir === 'long'
          ? Math.max(entry1 * 0.994, spot - capDist * 0.85)
          : Math.min(entry1 * 1.006, spot + capDist * 0.85);
        const entry = (entry1 + entry2) / 2;

        const slDist = Math.min(
          Math.max(atr * (fr.slMult || 1.5), spot * (fr.minSlPct || 0.006)),
          spot * (fr.maxSlPct || 0.025)
        );
        const tpDist = Math.min(
          Math.max(atr * (fr.tpMult || 3.0), slDist * 1.8),
          spot * (fr.maxTpPct || 0.055)
        );
        const sl = d1.dir === 'long' ? entry - slDist : entry + slDist;
        const tp = d1.dir === 'long' ? entry + tpDist : entry - tpDist;
        const be = d1.dir === 'long' ? entry + atr * fr.beMult : entry - atr * fr.beMult;

        const slDistPct = Math.abs((entry - sl) / entry) * 100;
        const tpDistPct = Math.abs((tp - entry) / entry) * 100;
        const rr = slDistPct > 0 ? tpDistPct / slDistPct : 0;
        const sugLev = (fr.leverage && fr.leverage >= 1) ? fr.leverage : suggestLeverage(slDistPct);

        const rsiDetailTxt = `${fr.rsi1Tf}:${r1 != null ? r1.toFixed(0) : '--'} / ${fr.rsi2Tf}:${r2 != null ? r2.toFixed(0) : '--'}`;
        const msg = [
          `⚡ SEÑAL TOCKE FRACTAL v14 (Majin) · ${formatTimeES()}`,
          `Escala: ${fr.name}`,
          `Activo: ${sym} · ${d1.dir === 'long' ? '🟢 LONG' : '🔴 SHORT'} · Apalanc. sugerido: ${sugLev}× (${CONFIG.minLev}×–${CONFIG.maxLev}×)`,
          `Puntaje: ${score}/100 · ADX ${fr.trigTf}: ${adxVal != null ? adxVal.toFixed(1) : '--'} · RSI (${rsiDetailTxt}) · RVOL: ${rvol != null ? rvol.toFixed(2) + '×' : '--'}`,
          `Superior: ${supNote} · ${emaNote}`,
          `Maestro (${fr.masterTf}): ${d1.badge} | Gatillo (${fr.trigTf}): ${p1.badge}${div ? ` | ⚡ DIV RSI (${div.age}v)` : ''}`,
          `────────────────────`,
          `🎯 E1/E2: $${fmtPrice(entry1)} / $${fmtPrice(entry2)} (avg $${fmtPrice(entry)})`,
          `🛑 Stop Loss: $${fmtPrice(sl)} (-${slDistPct.toFixed(2)}% | -${(slDistPct * sugLev).toFixed(1)}% a ${sugLev}×)`,
          `✅ Take Profit: $${fmtPrice(tp)} (+${tpDistPct.toFixed(2)}% | +${(tpDistPct * sugLev).toFixed(1)}% a ${sugLev}×)`,
          fr.useBe ? `🛡️ Break-Even en: $${fmtPrice(be)}` : `🛡️ Break-Even: OFF`,
          `📐 Ratio R:R: 1:${rr.toFixed(2)}`
        ].join('\n');

        const sent = await sendTelegram(msg);
        if (sent) {
          sentMap[dedupKey] = Date.now();
          changed = true;
          diagStats.sent++;
          if (!signalsHistory.some((h) => h && h.id === dedupKey)) {
            signalsHistory.unshift({
              id: dedupKey,
              ts: trigTs,
              sentAt: new Date().toISOString(),
              symbol: sym,
              fractalKey: fr.key,
              fractalName: fr.name,
              masterTf: fr.masterTf,
              trigTf: fr.trigTf,
              dir: d1.dir,
              score,
              entry1: Number(entry1.toFixed(6)),
              entry2: Number(entry2.toFixed(6)),
              entry: Number(entry.toFixed(6)),
              sl: Number(sl.toFixed(6)),
              tp: Number(tp.toFixed(6)),
              be: fr.useBe ? Number(be.toFixed(6)) : null,
              rr: Number(rr.toFixed(2)),
              lev: sugLev,
              adx: adxVal != null ? Number(adxVal.toFixed(1)) : null,
              rvol: rvol != null ? Number(rvol.toFixed(2)) : null
            });
            if (signalsHistory.length > CONFIG.maxHistoryItems) {
              signalsHistory = signalsHistory.slice(0, CONFIG.maxHistoryItems);
            }
            historyChanged = true;
          }
          console.log(`Enviada señal ${dedupKey} (${sugLev}x)`);
        } else {
          console.warn(`Señal NO marcada como enviada (${dedupKey}): Telegram no configurado o fallo de entrega.`);
        }
      } catch (e) {
        console.error(`Error en ${sym} [${fr.key}]:`, e.message);
      }
    }
    snapshotSymbols[sym] = {
      updatedAt: new Date().toISOString(),
      fractals: tfSummary
    };
  }

  console.log('[DIAG] summary', diagStats);

  if (CONFIG.writeSnapshot) {
    const snapPath = path.resolve(CONFIG.snapshotFile);
    fs.mkdirSync(path.dirname(snapPath), { recursive: true });
    const activeCfgSummary = activeFractals.map((f) => ({
      key: f.key,
      name: f.name,
      masterTf: f.masterTf,
      trigTf: f.trigTf,
      supTf: f.useSup ? f.supTf : null,
      d1Mode: f.d1Mode,
      dirFilter: f.dirFilter,
      minScore: f.minScore,
      adxMin: f.adxMin,
      slMult: f.slMult,
      tpMult: f.tpMult,
      useBe: Boolean(f.useBe),
      confirm3: f.confirm3 || 'bitman'
    }));
    fs.writeFileSync(snapPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      btcRegime,
      remoteCfgUpdatedAt: remoteCfg ? (remoteCfg.updatedAt || null) : null,
      activeScales: activeCfgSummary,
      allowedSymbols: CONFIG.symbols,
      prioritySymbol: 'BTCUSDT',
      primary: snapshotSymbols.BTCUSDT || null,
      symbols: snapshotSymbols
    }, null, 2) + '\n');
  }

  if (historyChanged || !fs.existsSync(histPath)) {
    fs.mkdirSync(path.dirname(histPath), { recursive: true });
    fs.writeFileSync(histPath, JSON.stringify(signalsHistory, null, 2) + '\n');
  }


  // Resumen diario opcional en Telegram (una vez al día a partir de las 22:00 hora España)
  try {
    const hourES = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', hour12: false }).format(new Date())) % 24;
    const summaryKey = `__daily_summary_${todayES}`;
    if (hourES === 22 && !sentMap[summaryKey]) {
      const activeNames = activeFractals.map((f) => f.key).join(', ') || 'ninguna';
      const biasTxt = (btcRegime && btcRegime.strongBias === 'long') ? '🟢 LONG' : (btcRegime && btcRegime.strongBias === 'short') ? '🔴 SHORT' : '🟡 MIXTO';
      const sMsg = [
        `🌙 Resumen Vigía TOCKE · ${todayES}`,
        `Escala activa: ${activeNames}`,
        `Régimen BTC (4h/1h): ${biasTxt}`,
        `Chequeos en esta pasada: ${diagStats.checked} · Señales enviadas ahora: ${diagStats.sent}`,
        `Estado: operativo 24/7 ✓`
      ].join('\n');
      const sOk = await sendTelegram(sMsg);
      if (sOk) {
        sentMap[summaryKey] = Date.now();
        changed = true;
      }
    }
  } catch (_) {}

  if (changed) {
    const keys = Object.keys(sentMap);
    if (keys.length > 250) {
      keys.sort((a, b) => sentMap[a] - sentMap[b]).slice(0, keys.length - 250).forEach((k) => delete sentMap[k]);
    }
    fs.writeFileSync(STATE_FILE, JSON.stringify(sentMap, null, 2));
  }
})();
