'use strict';

/**
 * INSILICO VIGÍA (Independiente)
 * Vigila pivotes / señales InSilico (ROJO ▼ y VERDE ▲) al cierre de vela en 4h, 8h, 1d y 1w.
 * NO modifica tocke_vigia.js, tocke_state.json ni market_snapshot.json.
 *
 * Modos en data/insilico_cfg.json (o variables de entorno):
 *   - mode: "single" -> vigila solo singleSymbol (ej. ETHUSDT, la operación abierta)
 *   - mode: "all"    -> vigila allSymbols (BTCUSDT, ETHUSDT, SOLUSDT)
 */

const fs = require('fs');
const path = require('path');

const CFG_FILE = process.env.INSILICO_CFG_FILE || path.join(process.cwd(), 'data', 'insilico_cfg.json');
const STATE_FILE = process.env.INSILICO_STATE_FILE || path.join(process.cwd(), 'insilico_state.json');

const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN || '';
const TG_CHAT_ID = process.env.TG_CHAT_ID || '';
const FORCE_TEST_TG = process.env.FORCE_TEST_TG === '1';

// Overrides opcionales desde workflow_dispatch
const ENV_MODE = process.env.INSILICO_MODE || '';       // "single" | "all"
const ENV_SYMBOL = process.env.INSILICO_SYMBOL || '';   // ej. "ETHUSDT"

const DEFAULT_CFG = {
  mode: 'single',
  singleSymbol: 'ETHUSDT',
  allSymbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
  timeframes: ['4h', '8h', '1d', '1w'],
  alertColors: ['red', 'green'],
  lookbackLeft: 5,
  lookbackRight: 5
};

function loadJson(file, fallback) {
  try {
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
  } catch (err) {
    console.warn(`[WARN] No se pudo leer ${file}:`, err.message);
  }
  return fallback;
}

function saveJson(file, obj) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

async function fetchKlines(symbol, interval, limit = 120) {
  const hosts = ['https://data-api.binance.vision', 'https://api.binance.com'];
  let lastErr = null;
  for (const h of hosts) {
    try {
      const url = `${h}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`Binance ${symbol} ${interval} HTTP ${res.status} (${h})`);
      const rows = await res.json();
      if (!Array.isArray(rows) || rows.length < 2) throw new Error(`Binance ${symbol} ${interval}: respuesta vacía (${h})`);
      // Usamos solo velas cerradas (descartamos la última vela en formación)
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
    }
  }
  throw lastErr || new Error(`Binance sin respuesta para ${symbol} ${interval}`);
}

/**
 * Detección de señal InSilico (▲ soporte / ▼ resistencia) en la vela confirmada más reciente.
 * Evalúa si el pivote de índice `idx = candles.length - 1 - R` es un máximo o mínimo local
 * estricto en la ventana [idx - L, idx + R], igual que la lógica estándar de pivotes S/R.
 */
function detectLatestInSilicoSignal(candles, left = 5, right = 5) {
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
      color: 'red',
      dir: 'down',
      label: 'INSILICO ROJO (▼)',
      reason: 'posible aviso de giro / cierre de LONG',
      pivotPrice: target.high,
      pivotTime: target.openTime,
      closePrice: latestClosed.close,
      confirmCloseTime: latestClosed.closeTime
    };
  }

  if (isPivotLow) {
    return {
      color: 'green',
      dir: 'up',
      label: 'INSILICO VERDE (▲)',
      reason: 'posible aviso de giro / cierre de SHORT',
      pivotPrice: target.low,
      pivotTime: target.openTime,
      closePrice: latestClosed.close,
      confirmCloseTime: latestClosed.closeTime
    };
  }

  return null;
}

function fmtPrice(p) {
  if (!isFinite(p)) return '--';
  if (p >= 1000) return `$${p.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${p.toFixed(2)}`;
}

async function sendTelegram(text) {
  if (!TG_BOT_TOKEN || !TG_CHAT_ID) {
    console.log('[TG SKIP] Faltan secrets TG_BOT_TOKEN / TG_CHAT_ID. Mensaje que se enviaría:\n' + text);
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

async function main() {
  const cfg = Object.assign({}, DEFAULT_CFG, loadJson(CFG_FILE, {}));
  const mode = (ENV_MODE || cfg.mode || 'single').toLowerCase() === 'all' ? 'all' : 'single';
  const singleSym = (ENV_SYMBOL || cfg.singleSymbol || 'ETHUSDT').toUpperCase().trim();
  const symbols = mode === 'all'
    ? (cfg.allSymbols || DEFAULT_CFG.allSymbols).map((s) => s.toUpperCase())
    : [singleSym];

  const timeframes = cfg.timeframes || DEFAULT_CFG.timeframes;
  const alertColors = new Set((cfg.alertColors || ['red', 'green']).map((c) => c.toLowerCase()));
  const left = Number(cfg.lookbackLeft) || 5;
  const right = Number(cfg.lookbackRight) || 5;

  console.log(`[INSILICO] Modo=${mode} · Símbolos=${symbols.join(',')} · TFs=${timeframes.join(',')} · L=${left}/R=${right}`);

  const state = loadJson(STATE_FILE, { sent: {}, lastRunAt: null });
  if (!state.sent || typeof state.sent !== 'object') state.sent = {};
  let changed = false;

  if (FORCE_TEST_TG) {
    const testMsg = [
      `🧪 TEST INSILICO VIGÍA`,
      `Modo: ${mode === 'all' ? 'TODOS' : 'SOLO OPERACIÓN ABIERTA'}`,
      `Vigilando: ${symbols.join(', ')}`,
      `Temporalidades: ${timeframes.map((t) => t.toUpperCase()).join(', ')}`,
      `Estado: conectado correctamente a Telegram ✓`
    ].join('\n');
    await sendTelegram(testMsg);
  }

  for (const sym of symbols) {
    for (const tf of timeframes) {
      try {
        const candles = await fetchKlines(sym, tf, 120);
        const sig = detectLatestInSilicoSignal(candles, left, right);
        if (!sig) {
          console.log(`  - ${sym} ${tf}: sin pivote confirmado nuevo`);
          continue;
        }
        if (!alertColors.has(sig.color)) continue;

        const key = `${sym}_${tf}_${sig.color}_${sig.pivotTime}`;
        if (state.sent[key]) {
          console.log(`  - ${sym} ${tf}: ${sig.label} ya avisado previamente`);
          continue;
        }

        const icon = sig.color === 'red' ? '🚨' : '🟢';
        const msg = [
          `${icon} ${sig.label} · ${sym} · ${tf.toUpperCase()}`,
          `Precio cierre: ${fmtPrice(sig.closePrice)}`,
          `Nivel pivote: ${fmtPrice(sig.pivotPrice)}`,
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
  // Limpieza ligera: mantener solo las últimas 200 claves
  const keys = Object.keys(state.sent);
  if (keys.length > 200) {
    keys.sort((a, b) => state.sent[a] - state.sent[b]);
    for (const k of keys.slice(0, keys.length - 200)) delete state.sent[k];
  }

  if (changed || !fs.existsSync(STATE_FILE)) {
    saveJson(STATE_FILE, state);
    console.log('[INSILICO] Estado actualizado en', STATE_FILE);
  }
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
