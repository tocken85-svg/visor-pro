#!/usr/bin/env node
/**
 * Daily Executive Briefing Bot -> Telegram (06:40 y 21:30 hora España)
 * Recopila datos reales de:
 *  - Precio BTC, RSI 1D/4h, SMA50/SMA200 (Binance)
 *  - Opciones Deribit (Max Pain, Call Wall, Put Wall, Put/Call Ratio)
 *  - Derivados y Liquidaciones (OI, Funding, Long/Short Ratio Binance Futures)
 *  - Macro: Brecha CCC - High Yield (FRED BAMLH0A3HYC - BAMLH0A0HYM2)
 *  - On-Chain & Sentimiento: Fear & Greed + Mempool + Estado Vigía TOCKE
 *  - Resumen táctico con Gemini IA (si existe GEMINI_API_KEY en Secrets) o motor local en español
 */

'use strict';

const fs = require('fs');
const path = require('path');

const TG_TOKEN = (process.env.TG_BOT_TOKEN || '').trim();
const TG_CHAT = (process.env.TG_CHAT_ID || '').trim();
const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const FORCE_SLOT = (process.env.FORCE_SLOT || '').trim().toLowerCase(); // 'morning' | 'night' | 'auto' | ''
const IS_MANUAL = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
const STATE_PATH = path.resolve('data/daily_briefing_state.json');
const HOTSPOTS_HIST_PATH = path.resolve('data/liq_hotspots_history.json');

function getMadridTimeParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const hour = parseInt(parts.hour, 10) % 24;
  const minute = parseInt(parts.minute, 10);
  return {
    isoDate: `${parts.year}-${parts.month}-${parts.day}`,
    dateStr: `${parts.day}/${parts.month}/${parts.year}`,
    timeStr: `${String(hour).padStart(2, '0')}:${parts.minute}`,
    hour,
    minute,
    totalMins: hour * 60 + minute
  };
}

function resolveSlot(madrid) {
  if (FORCE_SLOT === 'morning' || FORCE_SLOT === 'night' || FORCE_SLOT === 'test') return FORCE_SLOT;
  if (IS_MANUAL) return madrid.hour < 15 ? 'morning' : 'night';

  // Ventanas amplias (~2h30m) con deduplicación por sentSlots[fecha] para aguantar retrasos de GitHub Actions
  if (madrid.totalMins >= 6 * 60 + 25 && madrid.totalMins <= 9 * 60 + 0) return 'morning';
  if (madrid.totalMins >= 21 * 60 + 15 && madrid.totalMins <= 23 * 60 + 45) return 'night';
  return null;
}

async function fetchJson(url, timeoutMs = 10000) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'visor-pro-briefing-bot/1.0' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function fetchText(url, timeoutMs = 12000) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'visor-pro-briefing-bot/1.0' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

function calcRSI(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length <= period) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gains += d; else losses -= d;
  }
  let avgG = gains / period;
  let avgL = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + (d > 0 ? d : 0)) / period;
    avgL = (avgL * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  if (avgL === 0) return 100;
  const rs = avgG / avgL;
  return 100 - (100 / (1 + rs));
}

function calcSMA(closes, len) {
  if (!Array.isArray(closes) || closes.length < len) return null;
  let s = 0;
  for (let i = closes.length - len; i < closes.length; i++) s += closes[i];
  return s / len;
}

function fmtUsd(n, dec = 0) {
  if (n == null || !isFinite(n)) return '--';
  return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function fmtCompactUsd(n) {
  if (n == null || !isFinite(n)) return '--';
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${n.toFixed(0)}`;
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// 1. BTC Spot + Técnico (Binance)
async function getBtcTechnical() {
  const hosts = ['https://data-api.binance.vision', 'https://api.binance.com'];
  let ticker = null, k1d = null, k4h = null;
  for (const h of hosts) {
    try {
      [ticker, k1d, k4h] = await Promise.all([
        fetchJson(`${h}/api/v3/ticker/24hr?symbol=BTCUSDT`),
        fetchJson(`${h}/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=210`),
        fetchJson(`${h}/api/v3/klines?symbol=BTCUSDT&interval=4h&limit=60`)
      ]);
      if (ticker && ticker.lastPrice) break;
    } catch (_) {}
  }
  if (!ticker) return null;
  const price = parseFloat(ticker.lastPrice);
  if (!isFinite(price) || price <= 0) return null;
  const rawChg = parseFloat(ticker.priceChangePercent);
  const rawHigh = parseFloat(ticker.highPrice);
  const rawLow = parseFloat(ticker.lowPrice);
  const c1d = Array.isArray(k1d) ? k1d.map((x) => parseFloat(x[4])).filter((v) => isFinite(v)) : [];
  const c4h = Array.isArray(k4h) ? k4h.map((x) => parseFloat(x[4])).filter((v) => isFinite(v)) : [];
  return {
    price,
    chg24: isFinite(rawChg) ? rawChg : NaN,
    high24: isFinite(rawHigh) ? rawHigh : null,
    low24: isFinite(rawLow) ? rawLow : null,
    rsi1d: calcRSI(c1d, 14),
    rsi4h: calcRSI(c4h, 14),
    sma50: calcSMA(c1d, 50),
    sma200: calcSMA(c1d, 200)
  };
}

// 2. Opciones Deribit (Max Pain, Call Wall, Put Wall, PCR)
async function getDeribitOptions(spotPrice) {
  try {
    const res = await fetchJson('https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option', 12000);
    const list = Array.isArray(res && res.result) ? res.result : [];
    if (!list.length) return null;

    const months = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
    const parseExp = (expStr) => {
      const m = expStr.match(/^(\d{1,2})([A-Z]{3})(\d{2})$/);
      if (!m) return Infinity;
      return Date.UTC(2000 + parseInt(m[3], 10), months[m[2]] ?? 0, parseInt(m[1], 10), 8, 0, 0);
    };

    const byExp = new Map();
    const now = Date.now();
    for (const item of list) {
      const oi = Number(item.open_interest || 0);
      if (oi <= 0 || !item.instrument_name) continue;
      const parts = item.instrument_name.split('-');
      if (parts.length < 4) continue;
      const exp = parts[1];
      const strike = parseFloat(parts[2]);
      const type = parts[3]; // C or P
      const expMs = parseExp(exp);
      if (!isFinite(strike) || expMs < now) continue;
      if (!byExp.has(exp)) byExp.set(exp, { exp, expMs, strikes: new Map(), callOi: 0, putOi: 0 });
      const g = byExp.get(exp);
      if (!g.strikes.has(strike)) g.strikes.set(strike, { c: 0, p: 0 });
      const st = g.strikes.get(strike);
      if (type === 'C') { st.c += oi; g.callOi += oi; }
      else if (type === 'P') { st.p += oi; g.putOi += oi; }
    }

    // Elegir el vencimiento próximo con mayor liquidez (entre los 3 más cercanos)
    const sorted = Array.from(byExp.values()).sort((a, b) => a.expMs - b.expMs).slice(0, 3);
    if (!sorted.length) return null;
    const chosen = sorted.reduce((best, cur) => ((cur.callOi + cur.putOi) > (best.callOi + best.putOi) ? cur : best), sorted[0]);

    const strikeList = Array.from(chosen.strikes.entries()).map(([strike, v]) => ({ strike, c: v.c, p: v.p }));
    let callWall = { strike: null, oi: 0 };
    let putWall = { strike: null, oi: 0 };
    for (const s of strikeList) {
      if (s.c > callWall.oi) callWall = { strike: s.strike, oi: s.c };
      if (s.p > putWall.oi) putWall = { strike: s.strike, oi: s.p };
    }

    let maxPain = null, minPainVal = Infinity;
    for (const cand of strikeList) {
      let pain = 0;
      for (const s of strikeList) {
        if (cand.strike > s.strike) pain += (cand.strike - s.strike) * s.c;
        if (cand.strike < s.strike) pain += (s.strike - cand.strike) * s.p;
      }
      if (pain < minPainVal) { minPainVal = pain; maxPain = cand.strike; }
    }

    const pcr = chosen.callOi > 0 ? chosen.putOi / chosen.callOi : null;
    const totalOiBtc = chosen.callOi + chosen.putOi;
    const distPct = (spotPrice && maxPain) ? ((maxPain - spotPrice) / spotPrice) * 100 : null;
    return {
      expiry: chosen.exp,
      maxPain,
      distPct,
      callWall,
      putWall,
      pcr,
      totalOiBtc
    };
  } catch (e) {
    console.warn('[WARN] Deribit:', e.message);
    return null;
  }
}

// 3. Derivados y Liquidaciones (Binance Futures)
async function getDerivatives(spotPrice) {
  try {
    const [oiRes, premRes, lsRes] = await Promise.all([
      fetchJson('https://fapi.binance.com/fapi/v1/openInterest?symbol=BTCUSDT').catch(() => null),
      fetchJson('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT').catch(() => null),
      fetchJson('https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=BTCUSDT&period=4h&limit=1').catch(() => null)
    ]);
    const rawOi = oiRes ? parseFloat(oiRes.openInterest) : NaN;
    const oiBtc = isFinite(rawOi) ? rawOi : null;
    const oiUsd = (oiBtc != null && spotPrice != null && isFinite(spotPrice)) ? oiBtc * spotPrice : null;
    const rawFund = premRes ? parseFloat(premRes.lastFundingRate) * 100 : NaN;
    const funding = isFinite(rawFund) ? rawFund : null;
    const lsObj = Array.isArray(lsRes) && lsRes[0] ? lsRes[0] : null;
    const rawLs = lsObj ? parseFloat(lsObj.longShortRatio) : NaN;
    const lsRatio = isFinite(rawLs) ? rawLs : null;

    // Zonas estimadas de barrida (apalancamiento 25x ~ -3.8%/+3.8% y 10x ~ -9.2%/+9.2%)
    const liqLong25 = spotPrice ? spotPrice * 0.962 : null;
    const liqLong10 = spotPrice ? spotPrice * 0.908 : null;
    const liqShort25 = spotPrice ? spotPrice * 1.038 : null;
    const liqShort10 = spotPrice ? spotPrice * 1.092 : null;

    return { oiBtc, oiUsd, funding, lsRatio, liqLong25, liqLong10, liqShort25, liqShort10 };
  } catch (e) {
    console.warn('[WARN] Derivatives:', e.message);
    return null;
  }
}

// 4. Macro: Brecha CCC - High Yield (FRED)
async function getMacroCccHy() {
  try {
    const [cccCsv, hyCsv] = await Promise.all([
      fetchText('https://fred.stlouisfed.org/graph/fredgraph.csv?id=BAMLH0A3HYC', 12000),
      fetchText('https://fred.stlouisfed.org/graph/fredgraph.csv?id=BAMLH0A0HYM2', 12000)
    ]);
    const parseCsv = (txt) => {
      const m = new Map();
      for (const line of txt.trim().split(/\r?\n/).slice(1)) {
        const [d, v] = line.split(',');
        const num = parseFloat(v);
        if (d && isFinite(num)) m.set(d.trim(), num);
      }
      return m;
    };
    const mC = parseCsv(cccCsv);
    const mH = parseCsv(hyCsv);
    const dates = Array.from(mC.keys()).filter((d) => mH.has(d)).sort();
    if (!dates.length) return null;
    const lastD = dates[dates.length - 1];
    const prevD = dates[Math.max(0, dates.length - 6)];
    const spreadPb = Math.round((mC.get(lastD) - mH.get(lastD)) * 100);
    const prevPb = Math.round((mC.get(prevD) - mH.get(prevD)) * 100);
    return { date: lastD, spreadPb, delta5d: spreadPb - prevPb };
  } catch (e) {
    console.warn('[WARN] FRED CCC-HY:', e.message);
    return null;
  }
}

// 5. On-Chain & Sentimiento + Estado Local del Repo
async function getOnChainAndRepo() {
  let fng = null, fees = null, remoteCfg = null, snap = null;
  try {
    const r = await fetchJson('https://api.alternative.me/fng/?limit=2', 8000);
    if (r && Array.isArray(r.data) && r.data[0]) {
      fng = { value: parseInt(r.data[0].value, 10), label: r.data[0].value_classification };
    }
  } catch (_) {}
  try {
    fees = await fetchJson('https://mempool.space/api/v1/fees/recommended', 8000);
  } catch (_) {}
  try {
    const p = path.resolve('data/tocke_remote_cfg.json');
    if (fs.existsSync(p)) remoteCfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {}
  try {
    const p = path.resolve('data/market_snapshot.json');
    if (fs.existsSync(p)) snap = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {}
  let liqSeq = null;
  try {
    if (fs.existsSync(HOTSPOTS_HIST_PATH)) {
      const h = JSON.parse(fs.readFileSync(HOTSPOTS_HIST_PATH, 'utf8'));
      if (Array.isArray(h) && h.length >= 2) {
        const rec = h.slice(-5);
        const last = rec[rec.length - 1];
        const upSwept = rec.reduce((a, d) => a + (Array.isArray(d.sweptUpper) ? d.sweptUpper.length : 0), 0);
        const dnSwept = rec.reduce((a, d) => a + (Array.isArray(d.sweptLower) ? d.sweptLower.length : 0), 0);
        const upM = (Array.isArray(last.lastUpper) ? last.lastUpper : []).reduce((a, p) => a + (Number(p.estUsdM) || 0), 0);
        const dnM = (Array.isArray(last.lastLower) ? last.lastLower : []).reduce((a, p) => a + (Number(p.estUsdM) || 0), 0);
        liqSeq = `${rec.length}d: ${upSwept} barridos arriba / ${dnSwept} abajo · Activa ⬆️ ~$${upM.toFixed(0)}M vs ⬇️ ~$${dnM.toFixed(0)}M`;
      }
    }
  } catch (_) {}
  return { fng, fees, remoteCfg, snap, liqSeq };
}

function loadBriefingState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const j = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      if (j && typeof j === 'object') return j;
    }
  } catch (_) {}
  return { sentSlots: {}, updatedAt: null };
}

function saveBriefingState(st) {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(st, null, 2) + '\n', 'utf8');
  } catch (e) {
    console.warn('[WARN] No se pudo guardar estado diario:', e.message);
  }
}

function buildLocalVerdict(d) {
  const btc = d.btc || {};
  const opt = d.opt || {};
  const der = d.der || {};
  const mac = d.mac || {};
  const oc = d.oc || {};

  const trend = (btc.price && btc.sma200)
    ? (btc.price >= btc.sma200 ? 'alcista sobre SMA200' : 'bajista bajo SMA200')
    : 'en consolidación';
  const rsiTxt = btc.rsi1d != null
    ? (btc.rsi1d < 35 ? 'sobreventa diaria (zona de rebote/DCA)' : btc.rsi1d > 68 ? 'sobrecompra diaria (vigilar corrección)' : `RSI diario neutro (${btc.rsi1d.toFixed(1)})`)
    : 'RSI sin lectura';

  const optTxt = opt.maxPain
    ? `El imán de opciones (Max Pain ${opt.expiry}) está en ${fmtUsd(opt.maxPain)} (${opt.distPct != null && isFinite(opt.distPct) ? `${opt.distPct >= 0 ? '+' : ''}${opt.distPct.toFixed(1)}%` : '--'}), entre Put Wall ${fmtUsd(opt.putWall?.strike)} y Call Wall ${fmtUsd(opt.callWall?.strike)}.`
    : 'Sin lectura de opciones Deribit en esta pasada.';

  const macroTxt = mac.spreadPb != null
    ? (mac.spreadPb >= 900
        ? `Estrés crediticio alto (${mac.spreadPb} pb): históricamente zona de formación de suelo macro para acumular en spot sin prisas.`
        : mac.spreadPb >= 650
        ? `Brecha CCC–HY en vigilancia (${mac.spreadPb} pb): tensión moderada en crédito.`
        : `Crédito tranquilo (${mac.spreadPb} pb): entorno macro constructivo.`)
    : 'Brecha macro CCC–HY sin actualización hoy.';

  const action = (btc.rsi1d != null && btc.rsi1d < 38) || (oc.fng && oc.fng.value <= 25)
    ? 'Priorizar compras escalonadas en spot cerca de soportes y evitar apalancamiento agresivo.'
    : (btc.price && btc.sma200 && btc.price < btc.sma200)
    ? 'Respetar estructura bajista: esperar confirmación en soportes para largos o buscar cortos en rebotes a resistencias.'
    : 'Mantener disciplina en niveles clave sin perseguir el precio en mitad del rango.';

  return [
    `1) 🎯 <b>Qué hacer ahora:</b> ${escHtml(action)}`,
    `2) 🔮 <b>Lectura general:</b> BTC cotiza ${escHtml(trend)} con ${escHtml(rsiTxt)}. ${escHtml(optTxt)}`,
    `3) 🩸 <b>Tesis Macro:</b> ${escHtml(macroTxt)}`,
    `4) ⚠️ <b>Riesgo a vigilar:</b> Barridas de liquidez hacia ${fmtUsd(der.liqLong25)} (longs 25x) o ${fmtUsd(der.liqShort25)} (shorts 25x).`
  ].join('\n');
}

async function generateGeminiSummary(rawContext, slotLabel) {
  if (!GEMINI_KEY) return null;
  const models = ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-3.5-flash'];
  const systemPrompt = 'Eres un estratega práctico de criptomonedas y macroeconomía. Responde EXCLUSIVAMENTE en español claro, directo y sin mezclar inglés. PROHIBIDO notas mentales, LaTeX o markdown complejo. Máximo 4 bloques cortos y accionables.';
  const userPrompt = `Prepara el resumen ejecutivo del reporte de ${slotLabel} para Telegram con estos datos reales:
${rawContext}

Devuelve SOLO estos 4 puntos cortos (1-2 frases cada uno):
1) 🎯 Veredicto y qué hacer hoy
2) 🔮 Qué tiene pinta de pasar
3) 📍 Niveles clave (soporte, imán y resistencia)
4) ⚠️ Riesgo principal`;

  for (const model of models) {
    try {
      const genCfg = { temperature: 0.3, maxOutputTokens: 650 };
      if (/gemini-2\.5-flash/i.test(model)) genCfg.thinkingConfig = { thinkingBudget: 0 };
      const body = {
        contents: [{ parts: [{ text: userPrompt }] }],
        systemInstruction: { parts: [{ text: systemPrompt }] },
        generationConfig: genCfg
      };
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(14000)
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.warn(`[WARN] Gemini ${model} HTTP ${r.status}:`, j?.error?.message || '');
        continue;
      }
      const parts = j?.candidates?.[0]?.content?.parts;
      const clean = Array.isArray(parts) ? parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('\n').trim() : '';
      if (clean) return { model, text: clean };
      console.warn(`[WARN] Gemini ${model}: respuesta vacía`);
    } catch (err) {
      console.warn(`[WARN] Gemini ${model}:`, err?.message || err);
    }
  }
  return null;
}

function truncateHtmlSafe(html, maxLen = 4050) {
  const s = String(html || '');
  if (s.length <= maxLen) return s;
  let out = '';
  for (const line of s.split('\n')) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > maxLen) break;
    out = next;
  }
  if (!out) {
    let cut = s.slice(0, maxLen);
    const lo = cut.lastIndexOf('<'), lc = cut.lastIndexOf('>');
    if (lo > lc) cut = cut.slice(0, lo);
    const la = cut.lastIndexOf('&'), ls = cut.lastIndexOf(';');
    if (la > ls) cut = cut.slice(0, la);
    return cut.trim();
  }
  return out;
}

async function sendTelegramHtml(htmlText) {
  if (!TG_TOKEN || !TG_CHAT) {
    console.error('[ERR] Faltan TG_BOT_TOKEN o TG_CHAT_ID en Secrets.');
    return false;
  }
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TG_CHAT,
      text: truncateHtmlSafe(htmlText, 4050),
      parse_mode: 'HTML',
      disable_web_page_preview: true
    }),
    signal: AbortSignal.timeout(15000)
  });
  const j = await r.json().catch(() => ({}));
  console.log('[DIAG] tgBriefingResp', { status: r.status, ok: Boolean(r.ok && j.ok), desc: j.description || '' });
  return Boolean(r.ok && j.ok);
}

async function main() {
  const madrid = getMadridTimeParts();
  const slot = resolveSlot(madrid);
  console.log('[DIAG] Daily Briefing check', { madrid, slot, IS_MANUAL, FORCE_SLOT });

  if (!slot) {
    console.log('[SKIP] Fuera de ventana horaria España (06:40 / 21:30). Saliendo sin enviar.');
    return;
  }

  const prevState = loadBriefingState();
  const sentSlots = (prevState.sentSlots && typeof prevState.sentSlots === 'object') ? prevState.sentSlots : {};
  const todaySent = Array.isArray(sentSlots[madrid.isoDate]) ? sentSlots[madrid.isoDate] : [];
  if (slot !== 'test' && !IS_MANUAL && todaySent.includes(slot)) {
    console.log(`[SKIP] Reporte '${slot}' ya enviado hoy (${madrid.isoDate}). Evitando duplicado.`);
    return;
  }

  const slotTitle = slot === 'test' ? '🧪 REPORTE TEST INSTANTÁNEO' : slot === 'morning' ? '🌅 REPORTE MAÑANA (06:40)' : '🌙 REPORTE NOCHE (21:30)';

  const btc = await getBtcTechnical();
  const spot = btc ? btc.price : null;
  const [opt, der, mac, oc] = await Promise.all([
    getDeribitOptions(spot),
    getDerivatives(spot),
    getMacroCccHy(),
    getOnChainAndRepo()
  ]);

  const rawContext = [
    btc ? `BTC: ${fmtUsd(btc.price)} (${isFinite(btc.chg24) ? `${btc.chg24 >= 0 ? '+' : ''}${btc.chg24.toFixed(2)}%` : '--'} 24h) | Rango: ${fmtUsd(btc.low24)}–${fmtUsd(btc.high24)} | RSI 1D: ${btc.rsi1d?.toFixed(1) ?? '--'} | RSI 4h: ${btc.rsi4h?.toFixed(1) ?? '--'} | SMA50: ${fmtUsd(btc.sma50)} | SMA200: ${fmtUsd(btc.sma200)}` : 'BTC: sin datos',
    opt ? `Opciones Deribit (${opt.expiry}): Max Pain ${fmtUsd(opt.maxPain)} (${opt.distPct != null && isFinite(opt.distPct) ? `${opt.distPct.toFixed(1)}%` : '--'}) | Call Wall ${fmtUsd(opt.callWall.strike)} | Put Wall ${fmtUsd(opt.putWall.strike)} | PCR ${opt.pcr?.toFixed(2) ?? '--'} | OI ${opt.totalOiBtc.toFixed(0)} BTC` : 'Opciones: sin datos',
    der ? `Derivados Binance: OI ${fmtCompactUsd(der.oiUsd)} | Funding ${der.funding?.toFixed(4) ?? '--'}% | L/S Ratio ${der.lsRatio?.toFixed(2) ?? '--'} | Pools est. Longs ${fmtUsd(der.liqLong25)} / ${fmtUsd(der.liqLong10)} | Shorts ${fmtUsd(der.liqShort25)} / ${fmtUsd(der.liqShort10)}` : 'Derivados: sin datos',
    mac ? `Macro Brecha CCC-HY (${mac.date}): ${mac.spreadPb} pb (cambio 5d: ${mac.delta5d >= 0 ? '+' : ''}${mac.delta5d} pb)` : 'Macro CCC-HY: sin datos',
    oc.fng ? `Fear & Greed: ${oc.fng.value}/100 (${oc.fng.label})` : 'Fear & Greed: sin datos',
    oc.remoteCfg ? `Operativa Vigía activa: ${oc.remoteCfg.dirFilter || 'both'} | Score>=${oc.remoteCfg.minScore ?? '--'} | SL ${oc.remoteCfg.slMult ?? '--'}x | TP ${oc.remoteCfg.tpMult ?? '--'}x` : '',
    oc.liqSeq ? `Secuencia liquidez multi-día: ${oc.liqSeq}` : ''
  ].filter(Boolean).join('\n');

  const slotLabelES = slot === 'test' ? 'test instantáneo' : slot === 'morning' ? 'mañana' : 'noche';
  const ai = await generateGeminiSummary(rawContext, slotLabelES);
  const verdictHtml = ai
    ? escHtml(ai.text).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>') + `\n<i>(IA: ${escHtml(ai.model)})</i>`
    : buildLocalVerdict({ btc, opt, der, mac, oc });

  const lines = [
    `<b>${slotTitle} · VISOR PRO</b>`,
    `<i>${madrid.dateStr} · ${madrid.timeStr} (España)</i>`,
    '',
    `📊 <b>PRECIO Y TÉCNICO (BTC)</b>`,
    btc
      ? `• Spot: <b>${fmtUsd(btc.price)}</b> (${isFinite(btc.chg24) ? `${btc.chg24 >= 0 ? '+' : ''}${btc.chg24.toFixed(2)}%` : '--'} 24h)\n• Rango 24h: ${fmtUsd(btc.low24)} – ${fmtUsd(btc.high24)}\n• RSI 1D: <b>${btc.rsi1d?.toFixed(1) ?? '--'}</b> | RSI 4h: <b>${btc.rsi4h?.toFixed(1) ?? '--'}</b>\n• SMA50: ${fmtUsd(btc.sma50)} | SMA200: ${fmtUsd(btc.sma200)}`
      : '• Sin datos de Binance en esta pasada.',
    '',
    `🎯 <b>OPCIONES DERIBIT</b>`,
    opt
      ? `• Vencimiento: <b>${escHtml(opt.expiry)}</b> | OI: ${Math.round(opt.totalOiBtc).toLocaleString('en-US')} BTC\n• Max Pain: <b>${fmtUsd(opt.maxPain)}</b> (${opt.distPct != null && isFinite(opt.distPct) ? `${opt.distPct >= 0 ? '+' : ''}${opt.distPct.toFixed(1)}%` : '--'})\n• Put Wall (Soporte): <b>${fmtUsd(opt.putWall.strike)}</b> | Call Wall (Techo): <b>${fmtUsd(opt.callWall.strike)}</b>\n• Put/Call Ratio: <b>${opt.pcr?.toFixed(2) ?? '--'}</b>`
      : '• Sin datos de Deribit en esta pasada.',
    '',
    `🔥 <b>LIQUIDACIONES Y DERIVADOS</b>`,
    der
      ? `• OI Futures: <b>${fmtCompactUsd(der.oiUsd)}</b> | Funding: <b>${der.funding != null && isFinite(der.funding) ? der.funding.toFixed(4) + '%' : '--'}</b> | L/S: <b>${der.lsRatio?.toFixed(2) ?? '--'}</b>\n• Barrida Longs est.: ${fmtUsd(der.liqLong25)} (25x) / ${fmtUsd(der.liqLong10)} (10x)\n• Barrida Shorts est.: ${fmtUsd(der.liqShort25)} (25x) / ${fmtUsd(der.liqShort10)} (10x)`
      : '• Sin datos de Binance Futures en esta pasada.',
    '',
    `🩸 <b>MACRO Y ON-CHAIN</b>`,
    `• Brecha CCC–HY (FRED): <b>${mac ? `${mac.spreadPb} pb (${mac.delta5d >= 0 ? '+' : ''}${mac.delta5d} 5d)` : 'Sin datos'}</b>`,
    `• Fear &amp; Greed: <b>${oc.fng ? `${oc.fng.value}/100 (${escHtml(oc.fng.label)})` : '--'}</b>${oc.fees ? ` | Mempool: ${oc.fees.fastestFee} sat/vB` : ''}`,
    oc.remoteCfg
      ? `• Vigía 24/7: <b>${escHtml(String(oc.remoteCfg.dirFilter || 'both').toUpperCase())}</b> · Score≥${oc.remoteCfg.minScore ?? '--'} · SL ${oc.remoteCfg.slMult ?? '--'}× · TP ${oc.remoteCfg.tpMult ?? '--'}×`
      : null,
    oc.liqSeq
      ? `• Secuencia liquidez: <b>${escHtml(oc.liqSeq)}</b>`
      : null,
    '',
    `✨ <b>RESUMEN TÁCTICO</b>`,
    verdictHtml
  ].filter((x) => x !== null).join('\n');

  const ok = await sendTelegramHtml(lines);
  if (!ok) {
    process.exitCode = 1;
    return;
  }
  if (slot !== 'test' && !IS_MANUAL) {
    const nextSentSlots = Object.assign({}, sentSlots);
    const arr = Array.isArray(nextSentSlots[madrid.isoDate]) ? nextSentSlots[madrid.isoDate].slice() : [];
    if (!arr.includes(slot)) arr.push(slot);
    nextSentSlots[madrid.isoDate] = arr;
    Object.keys(nextSentSlots).sort().slice(0, Math.max(0, Object.keys(nextSentSlots).length - 10)).forEach((k) => delete nextSentSlots[k]);
    saveBriefingState({ sentSlots: nextSentSlots, updatedAt: new Date().toISOString() });
  }
}

main().catch((err) => {
  console.error('[FATAL] daily_briefing_tg:', err);
  process.exit(1);
});
