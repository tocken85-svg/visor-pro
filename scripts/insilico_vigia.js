'use strict';

/**
 * INSILICO VIGÍA (Independiente · v2.2)
 * Vigila señales InSilico (ROJO ▼ y VERDE ▲) al cierre de vela en:
 * 1m, 3m, 5m, 15m, 30m, 1h, 2h, 4h, 6h, 8h, 12h, 1d, 3d, 1w.
 * Soporta dos detectores en data/insilico_cfg.json:
 *   - detector: "leledec" (por defecto · idéntico al gráfico VISOR v3: leleLen=40, leleBars=10)
 *   - detector: "pivot"   (pivote local estricto con lookbackLeft / lookbackRight)
 */

const fs = require('fs');
const path = require('path');

const CFG_FILE = process.env.INSILICO_CFG_FILE || path.join(process.cwd(), 'data', 'insilico_cfg.json');
const STATE_FILE = process.env.INSILICO_STATE_FILE || path.join(process.cwd(), 'insilico_state.json');

const TG_BOT_TOKEN = (process.env.TG_BOT_TOKEN || '').trim();
const TG_CHAT_ID = (process.env.TG_CHAT_ID || '').trim();
const FORCE_TEST_TG = process.env.FORCE_TEST_TG === '1';

const ENV_MODE = process.env.INSILICO_MODE || '';
const ENV_SYMBOL = process.env.INSILICO_SYMBOL || '';

const ALLOWED_TIMEFRAMES = new Set([
  '1m', '3m', '5m', '15m', '30m',
  '1h', '2h', '4h', '6h', '8h', '12h',
  '1d', '3d', '1w'
]);

const DEFAULT_CFG = {
  mode: 'single',
  singleSymbol: 'ETHUSDT',
  allSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
  timeframes: ['15m', '30m', '1h', '2h', '4h', '8h', '1d', '1w'],
  alertColors: ['red', 'green'],
  detector: 'leledec',
  leleLen: 40,
  leleBars: 10,
  lookbackLeft: 5,
  lookbackRight: 5
};

const BINANCE_BASES = [
  'https://data-api.binance.vision',
  'https://api.binance.com'
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadJson(file, fallback) {
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {
    console.warn(`[WARN] No se pudo leer ${file}:`, err.message);
  }
  return fallback;
}

function saveJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function getLimitForTf(tf, cfg) {
  if (cfg.detector === 'leledec') {
    return Math.max(220, cfg.leleLen * 4 + 40);
  }
  const minNeeded = (cfg.lookbackLeft + cfg.lookbackRight) * 4 + 40;
  if (['1m', '3m', '5m'].includes(tf)) return Math.max(180, minNeeded);
  if (['15m', '30m', '1h', '2h'].includes(tf)) return Math.max(150, minNeeded);
  return Math.max(120, minNeeded);
}

async function fetchKlines(symbol, interval, limit = 220) {
  let lastErr = null;
  for (const base of BINANCE_BASES) {
    const url = `${base}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) {
          lastErr = new Error(`${base} HTTP ${res.status}`);
          if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
          await sleep(400 * attempt);
          continue;
        }
        const rows = await res.json();
        if (!Array.isArray(rows) || rows.length < 2) {
          lastErr = new Error(`${base} respuesta vacía`);
          continue;
        }
        const closed = rows.slice(0, -1);
        return closed.map((r) => ({
          openTime: Number(r[0]),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
          closeTime: Number(r[6])
        }));
      } catch (err) {
        lastErr = err;
        await sleep(400 * attempt);
      }
    }
  }
  throw new Error(`Binance ${symbol} ${interval}: ${lastErr ? lastErr.message : 'sin datos'}`);
}

/**
 * Detector Leledec (idéntico al gráfico de index.html: leleLen=40, leleBars=10).
 * Evalúa si la última vela CERRADA dispara señal de agotamiento alcista (▲) o bajista (▼).
 */
function detectLatestLeledecSignal(candles, leleLen = 40, leleBars = 10) {
  const n = Array.isArray(candles) ? candles.length : 0;
  if (n < Math.max(20, leleLen + 5)) return null;

  let bIdx = 0;
  let sIdx = 0;
  let lastSig = 0;

  for (let i = 0; i < n; i++) {
    if (i >= 4) {
      if (candles[i].close > candles[i - 4].close) bIdx++;
      if (candles[i].close < candles[i - 4].close) sIdx++;
    }
    let hi = -Infinity;
    let lo = Infinity;
    const from = Math.max(0, i - leleLen + 1);
    for (let j = from; j <= i; j++) {
      if (candles[j].high > hi) hi = candles[j].high;
      if (candles[j].low < lo) lo = candles[j].low;
    }
    let sig = 0;
    if (bIdx > leleBars && candles[i].close < candles[i].open && candles[i].high >= hi) {
      bIdx = 0;
      sig = -1;
    } else if (sIdx > leleBars && candles[i].close > candles[i].open && candles[i].low <= lo) {
      sIdx = 0;
      sig = 1;
    }
    if (i === n - 1) lastSig = sig;
  }

  const latest = candles[n - 1];
  if (lastSig === -1) {
    return {
      detector: 'leledec',
      color: 'red',
      dir: 'down',
      label: 'INSILICO ROJO (▼)',
      reason: 'agotamiento alcista Leledec / posible giro o cierre de LONG',
      pivotPrice: latest.high,
      pivotTime: latest.openTime,
      closePrice: latest.close,
      confirmCloseTime: latest.closeTime
    };
  }
  if (lastSig === 1) {
    return {
      detector: 'leledec',
      color: 'green',
      dir: 'up',
      label: 'INSILICO VERDE (▲)',
      reason: 'agotamiento bajista Leledec / posible giro o cierre de SHORT',
      pivotPrice: latest.low,
      pivotTime: latest.openTime,
      closePrice: latest.close,
      confirmCloseTime: latest.closeTime
    };
  }
  return null;
}

/**
 * Detector de pivote local estricto (lookbackLeft / lookbackRight).
 */
function detectLatestPivotSignal(candles, left = 5, right = 5) {
  if (!Array.isArray(candles) || candles.length < left + right + 3) return null;
  const idx = candles.length - 1 - right;
  const target = candles[idx];
  const latestClosed = candles[candles.length - 1];

  let isPivotHigh = true;
  let isPivotLow = true;

  for (let i = idx - left; i <= idx + right; i++) {
    if (i === idx) continue;
    if (candles[i].high >= target.high) isPivotHigh = false;
    if (candles[i].low <= target.low) isPivotLow = false;
  }

  if (isPivotHigh) {
    return {
      detector: 'pivot',
      color: 'red',
      dir: 'down',
      label: 'INSILICO ROJO (▼)',
      reason: 'pivote máximo confirmado / posible giro o cierre de LONG',
      pivotPrice: target.high,
      pivotTime: target.openTime,
      closePrice: latestClosed.close,
      confirmCloseTime: latestClosed.closeTime
    };
  }

  if (isPivotLow) {
    return {
      detector: 'pivot',
      color: 'green',
      dir: 'up',
      label: 'INSILICO VERDE (▲)',
      reason: 'pivote mínimo confirmado / posible giro o cierre de SHORT',
      pivotPrice: target.low,
      pivotTime: target.openTime,
      closePrice: latestClosed.close,
      confirmCloseTime: latestClosed.closeTime
    };
  }

  return null;
}

function detectLatestInSilicoSignal(candles, cfgOrLeft = 5, right = 5) {
  if (cfgOrLeft && typeof cfgOrLeft === 'object') {
    if (cfgOrLeft.detector === 'pivot') {
      return detectLatestPivotSignal(candles, cfgOrLeft.lookbackLeft, cfgOrLeft.lookbackRight);
    }
    return detectLatestLeledecSignal(candles, cfgOrLeft.leleLen, cfgOrLeft.leleBars);
  }
  return detectLatestPivotSignal(candles, cfgOrLeft, right);
}

function fmtPrice(p) {
  if (!Number.isFinite(p)) return '--';
  if (p >= 1000) return `$${p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (p >= 1) return `$${p.toFixed(2)}`;
  return `$${p.toFixed(4)}`;
}

async function sendTelegram(text) {
  if (!TG_BOT_TOKEN || !TG_CHAT_ID) {
    console.log('[TG SKIP] Faltan secrets TG_BOT_TOKEN / TG_CHAT_ID.');
    return false;
  }
  const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TG_CHAT_ID,
      text,
      disable_web_page_preview: true
    }),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    console.error(`[TG ERROR] HTTP ${res.status}: ${errTxt}`);
    return false;
  }
  console.log('[TG OK] Mensaje enviado a Telegram');
  return true;
}

function sanitizeCfg(raw) {
  const cfg = Object.assign({}, DEFAULT_CFG, raw || {});
  const detector = String(cfg.detector || DEFAULT_CFG.detector).toLowerCase() === 'pivot' ? 'pivot' : 'leledec';
  const left = Math.max(1, Math.min(25, Number(cfg.lookbackLeft) || 5));
  const right = Math.max(1, Math.min(25, Number(cfg.lookbackRight) || 5));
  const leleLen = Math.max(10, Math.min(120, Number(cfg.leleLen) || 40));
  const leleBars = Math.max(3, Math.min(40, Number(cfg.leleBars) || 10));

  const rawTfs = Array.isArray(cfg.timeframes) && cfg.timeframes.length
    ? cfg.timeframes
    : DEFAULT_CFG.timeframes;
  const timeframes = rawTfs
    .map((t) => String(t).trim().toLowerCase())
    .filter((t) => ALLOWED_TIMEFRAMES.has(t));
  const finalTfs = timeframes.length ? timeframes : DEFAULT_CFG.timeframes;

  const allSymbols = Array.isArray(cfg.allSymbols) && cfg.allSymbols.length
    ? cfg.allSymbols.map((s) => String(s).toUpperCase().trim()).filter(Boolean)
    : DEFAULT_CFG.allSymbols;

  return {
    ...cfg,
    detector,
    leleLen,
    leleBars,
    lookbackLeft: left,
    lookbackRight: right,
    timeframes: finalTfs,
    allSymbols,
    singleSymbol: String(cfg.singleSymbol || DEFAULT_CFG.singleSymbol).toUpperCase().trim()
  };
}

async function main() {
  const cfg = sanitizeCfg(loadJson(CFG_FILE, {}));
  const mode = (ENV_MODE || cfg.mode || 'single').toLowerCase() === 'all' ? 'all' : 'single';
  const singleSym = (ENV_SYMBOL || cfg.singleSymbol || 'ETHUSDT').toUpperCase().trim();
  const symbols = mode === 'all' ? cfg.allSymbols : [singleSym];

  const alertColors = new Set((cfg.alertColors || ['red', 'green']).map((c) => String(c).toLowerCase()));
  console.log(`[INSILICO] Modo=${mode} · Detector=${cfg.detector} · Símbolos=${symbols.join(',')} · TFs=${cfg.timeframes.join(',')} · L=${cfg.lookbackLeft}/R=${cfg.lookbackRight}`);

  const state = loadJson(STATE_FILE, { sent: {}, lastRunAt: null });
  if (!state.sent || typeof state.sent !== 'object') state.sent = {};
  let changed = false;

  if (FORCE_TEST_TG) {
    await sendTelegram([
      '🧪 TEST INSILICO VIGÍA v2.2',
      `Modo: ${mode === 'all' ? 'TODOS' : 'SOLO OPERACIÓN ABIERTA'}`,
      `Detector: ${cfg.detector === 'leledec' ? `Leledec (${cfg.leleLen}/${cfg.leleBars})` : `Pivote (${cfg.lookbackLeft}/${cfg.lookbackRight})`}`,
      `Vigilando: ${symbols.join(', ')}`,
      `Temporalidades: ${cfg.timeframes.map((t) => t.toUpperCase()).join(', ')}`,
      'Estado: conectado correctamente a Telegram ✓'
    ].join('\n'));
  }

  for (const sym of symbols) {
    for (const tf of cfg.timeframes) {
      try {
        const limit = getLimitForTf(tf, cfg);
        const candles = await fetchKlines(sym, tf, limit);
        const sig = detectLatestInSilicoSignal(candles, cfg);
        if (!sig || !alertColors.has(sig.color)) {
          console.log(`  - ${sym} ${tf}: sin señal confirmada nueva (${cfg.detector})`);
          continue;
        }

        const key = `${sym}_${tf}_${sig.detector}_${sig.color}_${sig.pivotTime}`;
        if (state.sent[key]) {
          console.log(`  - ${sym} ${tf}: ${sig.label} ya avisado previamente`);
          continue;
        }

        const icon = sig.color === 'red' ? '🚨' : '🟢';
        const msg = [
          `${icon} ${sig.label} · ${sym} · ${tf.toUpperCase()}`,
          `Detector: ${sig.detector === 'leledec' ? 'Leledec (Gráfico)' : `Pivote (${cfg.lookbackLeft}/${cfg.lookbackRight})`}`,
          `Precio cierre: ${fmtPrice(sig.closePrice)}`,
          `Nivel clave: ${fmtPrice(sig.pivotPrice)}`,
          `Motivo: ${sig.reason}`
        ].join('\n');

        console.log(`  >> ALERTA: ${sym} ${tf} ${sig.label} @ ${fmtPrice(sig.closePrice)}`);
        const ok = await sendTelegram(msg);
        if (ok) {
          state.sent[key] = Date.now();
          changed = true;
        }
      } catch (err) {
        console.error(`  [ERROR] ${sym} ${tf}:`, err.message);
      }
    }
  }

  state.lastRunAt = new Date().toISOString();
  const keys = Object.keys(state.sent);
  if (keys.length > 400) {
    keys.sort((a, b) => state.sent[a] - state.sent[b]);
    for (const k of keys.slice(0, keys.length - 400)) delete state.sent[k];
  }

  if (changed || !fs.existsSync(STATE_FILE)) {
    saveJsonAtomic(STATE_FILE, state);
    console.log('[INSILICO] Estado actualizado en', STATE_FILE);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[FATAL]', err);
    process.exit(1);
  });
}

module.exports = {
  detectLatestInSilicoSignal,
  detectLatestLeledecSignal,
  detectLatestPivotSignal,
  sanitizeCfg,
  ALLOWED_TIMEFRAMES
};
