#!/usr/bin/env node
/**
 * 🔥 PUNTOS CALIENTES · BTC (Pools de Liquidación e Imanes) -> Telegram
 * Horario automático España: 06:45, 15:00 y 20:00 (Europe/Madrid)
 * Guarda estado en data/liq_hotspots_state.json para detectar pools "Recogidos" y "Pendientes".
 */

'use strict';

const fs = require('fs');
const path = require('path');

const TG_TOKEN = (process.env.TG_BOT_TOKEN || '').trim();
const TG_CHAT = (process.env.TG_CHAT_ID || '').trim();
const FORCE_SLOT = (process.env.FORCE_SLOT || '').trim().toLowerCase(); // 'morning' | 'afternoon' | 'evening' | 'test' | 'auto' | ''
const IS_MANUAL = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
const STATE_PATH = path.resolve('data/liq_hotspots_state.json');
const HISTORY_PATH = path.resolve('data/liq_hotspots_history.json');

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
  if (['morning', 'afternoon', 'evening', 'test'].includes(FORCE_SLOT)) return FORCE_SLOT;
  if (IS_MANUAL) return 'test';

  // Ventanas amplias (~2h20m) con deduplicación por sentSlots[fecha] para aguantar retrasos de GitHub Actions
  if (madrid.totalMins >= 6 * 60 + 30 && madrid.totalMins <= 8 * 60 + 50) return 'morning';
  if (madrid.totalMins >= 14 * 60 + 45 && madrid.totalMins <= 17 * 60 + 10) return 'afternoon';
  if (madrid.totalMins >= 19 * 60 + 45 && madrid.totalMins <= 22 * 60 + 10) return 'evening';
  return null;
}

async function fetchJson(url, timeoutMs = 10000) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'visor-pro-hotspots-bot/1.0' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

function roundPrice(p) {
  if (!isFinite(p)) return 0;
  if (p >= 10000) return Math.round(p / 10) * 10;
  if (p >= 1000) return Math.round(p / 5) * 5;
  return Math.round(p);
}

function fmtPriceDollar(p) {
  return `${Math.round(p)}$`;
}

function fmtEstUsd(usd) {
  if (usd == null || !isFinite(usd) || usd <= 0) return '--';
  if (usd >= 1e9) return `~$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `~$${(usd / 1e6).toFixed(1)}M`;
  if (usd >= 1e3) return `~$${Math.round(usd / 1e3)}K`;
  return `~$${Math.round(usd)}`;
}

function fmtEstUsdM(estUsdM) {
  if (estUsdM == null || !isFinite(estUsdM) || estUsdM <= 0) return '--';
  if (estUsdM >= 1000) return `~$${(estUsdM / 1000).toFixed(2)}B`;
  return `~$${Number(estUsdM).toFixed(1)}M`;
}

function loadPrevState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    }
  } catch (_) {}
  return { lastPrice: null, upper: [], lower: [], updatedAt: null };
}

function saveState(st) {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(st, null, 2) + '\n', 'utf8');
  } catch (e) {
    console.warn('[WARN] No se pudo guardar estado:', e.message);
  }
}

function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (_) {}
  return [];
}

function saveHistory(hist) {
  try {
    fs.mkdirSync(path.dirname(HISTORY_PATH), { recursive: true });
    const trimmed = Array.isArray(hist) ? hist.slice(-60) : [];
    fs.writeFileSync(HISTORY_PATH, JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
  } catch (e) {
    console.warn('[WARN] No se pudo guardar historial:', e.message);
  }
}

function summarizeSequenceShort(hist) {
  if (!Array.isArray(hist) || hist.length < 2) return null;
  const recent = hist.slice(-5);
  const last = recent[recent.length - 1];
  const prev = recent[recent.length - 2];
  const upSum = (Array.isArray(last.lastUpper) ? last.lastUpper : []).reduce((a, p) => a + (Number(p && p.estUsdM) || 0), 0);
  const loSum = (Array.isArray(last.lastLower) ? last.lastLower : []).reduce((a, p) => a + (Number(p && p.estUsdM) || 0), 0);
  const prevUpSwept = (prev.sweptUpper || []).length;
  const prevLoSwept = (prev.sweptLower || []).length;
  const curUpSwept = (last.sweptUpper || []).length;
  const curLoSwept = (last.sweptLower || []).length;
  const fell = (last.closePrice != null && prev.closePrice != null) ? last.closePrice < prev.closePrice : false;
  const rose = (last.closePrice != null && prev.closePrice != null) ? last.closePrice > prev.closePrice : false;

  if ((prevUpSwept > 0 || curUpSwept > 0) && fell && loSum > upSum * 1.1) {
    return `Barrió arriba (${prevUpSwept + curUpSwept} pool/s), giró a la baja y ahora pesa más la liquidez inferior (~$${loSum.toFixed(0)}M vs ~$${upSum.toFixed(0)}M arriba) → sesgo bajista.`;
  }
  if ((prevLoSwept > 0 || curLoSwept > 0) && rose && upSum > loSum * 1.1) {
    return `Absorbió abajo (${prevLoSwept + curLoSwept} pool/s), recuperó y domina la liquidez superior (~$${upSum.toFixed(0)}M vs ~$${loSum.toFixed(0)}M abajo) → sesgo alcista.`;
  }
  if (curLoSwept > 0 && loSum > upSum * 1.15 && fell) {
    return `Cascada inferior: sigue comiéndose pools abajo y reponiendo liquidez abajo (~$${loSum.toFixed(0)}M vs ~$${upSum.toFixed(0)}M) → presión bajista.`;
  }
  return `Últimos ${recent.length} días: ${recent.reduce((a, d) => a + (d.sweptUpper || []).length, 0)} barridos arriba / ${recent.reduce((a, d) => a + (d.sweptLower || []).length, 0)} abajo · Activa: ⬆️ ~$${upSum.toFixed(0)}M vs ⬇️ ~$${loSum.toFixed(0)}M.`;
}

function appendDayHistory(hist, madrid, slot, price, oiUsd, pools, magnet, swept) {
  const arr = Array.isArray(hist) ? hist.slice() : [];
  let entry = arr.find((d) => d && d.date === madrid.isoDate);
  if (!entry) {
    entry = {
      date: madrid.isoDate,
      source: 'gh_24_7',
      openPrice: Math.round(price),
      highPrice: Math.round(price),
      lowPrice: Math.round(price),
      closePrice: Math.round(price),
      sweptUpper: [],
      sweptLower: [],
      lastUpper: [],
      lastLower: [],
      lastMagnet: null,
      snapshots: []
    };
    arr.push(entry);
    arr.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }
  entry.source = 'gh_24_7';
  entry.highPrice = Math.max(entry.highPrice || price, Math.round(price));
  entry.lowPrice = Math.min(entry.lowPrice || price, Math.round(price));
  entry.closePrice = Math.round(price);
  entry.lastUpper = pools.upper;
  entry.lastLower = pools.lower;
  entry.lastMagnet = magnet ? magnet.price : null;
  entry.oiUsd = Math.round(oiUsd);

  entry.sweptUpper = Array.isArray(entry.sweptUpper) ? entry.sweptUpper : [];
  entry.sweptLower = Array.isArray(entry.sweptLower) ? entry.sweptLower : [];
  const nowIso = new Date().toISOString();
  const dedupPush = (list, item) => {
    if (!list.some((x) => Math.abs((x.price || 0) - item.price) / Math.max(1, item.price) < 0.005)) {
      list.push(item);
    }
  };
  for (const s of swept) {
    const rec = { price: s.price, estUsdM: s.estUsdM ?? null, at: nowIso, timeES: madrid.timeStr };
    if (s.side === 'superior') dedupPush(entry.sweptUpper, rec);
    else dedupPush(entry.sweptLower, rec);
  }
  entry.snapshots = Array.isArray(entry.snapshots) ? entry.snapshots : [];
  entry.snapshots.push({
    at: nowIso,
    timeES: madrid.timeStr,
    slot,
    price: Math.round(price),
    oiUsd: Math.round(oiUsd),
    upper: pools.upper,
    lower: pools.lower,
    magnet: magnet ? magnet.price : null
  });
  if (entry.snapshots.length > 10) entry.snapshots = entry.snapshots.slice(-10);
  return arr;
}

async function fetchBtcKlinesAndOi() {
  const hosts = ['https://data-api.binance.vision', 'https://api.binance.com'];
  let k1h = null, k4h = null, ticker = null;
  for (const h of hosts) {
    try {
      [ticker, k1h, k4h] = await Promise.all([
        fetchJson(`${h}/api/v3/ticker/24hr?symbol=BTCUSDT`),
        fetchJson(`${h}/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=48`),
        fetchJson(`${h}/api/v3/klines?symbol=BTCUSDT&interval=4h&limit=60`)
      ]);
      if (ticker && ticker.lastPrice) break;
    } catch (_) {}
  }
  if (!ticker) throw new Error('No se pudo obtener precio BTC de Binance');

  const oiRes = await fetchJson('https://fapi.binance.com/fapi/v1/openInterest?symbol=BTCUSDT').catch(() => null);
  const price = parseFloat(ticker.lastPrice);
  const parsedOi = oiRes ? parseFloat(oiRes.openInterest) : NaN;
  const oiLive = isFinite(parsedOi) && parsedOi > 0;
  const oiBtc = oiLive ? parsedOi : 85000;
  const oiUsd = oiBtc * price;

  const parseK = (arr) => (Array.isArray(arr) ? arr.map((x) => ({
    t: x[0],
    o: parseFloat(x[1]),
    h: parseFloat(x[2]),
    l: parseFloat(x[3]),
    c: parseFloat(x[4]),
    v: parseFloat(x[5])
  })) : []);

  return {
    price,
    high24: parseFloat(ticker.highPrice),
    low24: parseFloat(ticker.lowPrice),
    oiUsd,
    oiLive,
    k1h: parseK(k1h),
    k4h: parseK(k4h)
  };
}

/**
 * Estima pools de liquidación reales combinando:
 *  - Pivotes recientes (máximos/mínimos donde se acumulan stops y entradas apalancadas 50x/25x/10x)
 *  - Zonas de liquidación por apalancamiento sobre el rango reciente
 *  - Agrupación por clusters para evitar precios repetidos
 */
function computeLiquidationPools(price, k1h, k4h, oiUsd) {
  const candidatesUp = [];
  const candidatesDown = [];

  const addCand = (arr, lvl, weight) => {
    if (!isFinite(lvl) || lvl <= 0) return;
    const distPct = Math.abs(lvl - price) / price;
    if (distPct < 0.004 || distPct > 0.14) return; // entre 0.4% y 14% del spot
    arr.push({ price: roundPrice(lvl), weight });
  };

  // 1. Pivotes locales en 1h (stops cortos) y 4h (stops fuertes)
  const scanPivots = (candles, mult) => {
    for (let i = 2; i < candles.length - 2; i++) {
      const c = candles[i];
      const volScore = Math.log10(Math.max(10, c.v * c.c)) * mult;
      if (c.h >= candles[i - 1].h && c.h >= candles[i - 2].h && c.h >= candles[i + 1].h && c.h >= candles[i + 2].h) {
        if (c.h > price) addCand(candidatesUp, c.h * 1.0025, volScore * 1.2);
      }
      if (c.l <= candles[i - 1].l && c.l <= candles[i - 2].l && c.l <= candles[i + 1].l && c.l <= candles[i + 2].l) {
        if (c.l < price) addCand(candidatesDown, c.l * 0.9975, volScore * 1.2);
      }
    }
  };
  scanPivots(k1h, 1.0);
  scanPivots(k4h, 1.6);

  // 2. Bandas de apalancamiento estándar desde cierres recientes (50x ~1.9%, 25x ~3.8%, 10x ~9.2%)
  const recentCloses = k1h.slice(-16).map((x) => x.c);
  const avgRecent = recentCloses.length ? recentCloses.reduce((a, b) => a + b, 0) / recentCloses.length : price;
  const oiFactor = Math.max(0.8, Math.min(2.2, (oiUsd || 5e9) / 5e9));
  [
    { pct: 0.019, w: 11 * oiFactor },
    { pct: 0.038, w: 15 * oiFactor },
    { pct: 0.062, w: 13 * oiFactor },
    { pct: 0.092, w: 17 * oiFactor }
  ].forEach(({ pct, w }) => {
    addCand(candidatesUp, avgRecent * (1 + pct), w);
    addCand(candidatesDown, avgRecent * (1 - pct), w);
  });

  // 3. Agrupar clusters cercanos (tolerancia 0.9%)
  const cluster = (items, isUp) => {
    items.sort((a, b) => a.price - b.price);
    const groups = [];
    for (const it of items) {
      const last = groups[groups.length - 1];
      if (last && Math.abs(it.price - last.price) / last.price < 0.009) {
        const totW = last.weight + it.weight;
        last.price = roundPrice((last.price * last.weight + it.price * it.weight) / totW);
        last.weight = totW;
      } else {
        groups.push({ price: it.price, weight: it.weight });
      }
    }
    const totalW = groups.reduce((acc, g) => acc + g.weight, 0);
    const sideBudgetUsd = (oiUsd || 5e9) * 0.06;
    const denom = Math.max(totalW, 120);
    // Ordenar por peso y quedarse con los 3 más relevantes, luego ordenar por cercanía al spot
    const top = groups.sort((a, b) => b.weight - a.weight).slice(0, 3);
    top.sort((a, b) => isUp ? (a.price - b.price) : (b.price - a.price));
    return top.map((x) => {
      const estUsd = (x.weight / denom) * sideBudgetUsd;
      const estUsdM = Number((estUsd / 1e6).toFixed(1));
      let sizeLabel = 'Pool pequeño', fires = '🔥';
      if (x.weight >= 28) { sizeLabel = 'Pool grande'; fires = '🔥🔥🔥'; }
      else if (x.weight >= 17) { sizeLabel = 'Pool medio'; fires = '🔥🔥'; }
      return { price: x.price, weight: Number(x.weight.toFixed(1)), estUsdM, sizeLabel, fires };
    });
  };

  return {
    upper: cluster(candidatesUp, true),
    lower: cluster(candidatesDown, false)
  };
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
  console.log('[DIAG] tgHotspotsResp', { status: r.status, ok: Boolean(r.ok && j.ok), desc: j.description || '' });
  return Boolean(r.ok && j.ok);
}

async function main() {
  const madrid = getMadridTimeParts();
  const slot = resolveSlot(madrid);
  console.log('[DIAG] Liq Hotspots check', { madrid, slot, IS_MANUAL, FORCE_SLOT });

  if (!slot) {
    console.log('[SKIP] Fuera de ventana horaria España (06:45 / 15:00 / 20:00).');
    return;
  }

  const prev = loadPrevState();
  const sentSlots = (prev.sentSlots && typeof prev.sentSlots === 'object') ? prev.sentSlots : {};
  const todaySent = Array.isArray(sentSlots[madrid.isoDate]) ? sentSlots[madrid.isoDate] : [];
  if (slot !== 'test' && !IS_MANUAL && todaySent.includes(slot)) {
    console.log(`[SKIP] Franja '${slot}' ya enviada hoy (${madrid.isoDate}). Evitando duplicado.`);
    return;
  }

  const mkt = await fetchBtcKlinesAndOi();
  const { price, k1h, k4h, oiUsd, oiLive } = mkt;

  // Comprobar si algún pool previo fue barrido/recogido ESTRICTAMENTE DESDE el último estado guardado
  const prevMs = prev.updatedAt ? Date.parse(prev.updatedAt) : NaN;
  const sincePrev = isFinite(prevMs)
    ? k1h.filter((x) => x.t >= prevMs)
    : k1h.slice(-12);
  const hi12 = sincePrev.length ? Math.max(price, ...sincePrev.map((x) => x.h)) : price;
  const lo12 = sincePrev.length ? Math.min(price, ...sincePrev.map((x) => x.l)) : price;

  const swept = [];
  const pendingLower = [];
  const pendingUpper = [];

  for (const p of (prev.upper || [])) {
    if (hi12 >= p.price) swept.push({ ...p, side: 'superior' });
    else if (p.price > price * 1.003) pendingUpper.push(p);
  }
  for (const p of (prev.lower || [])) {
    if (lo12 <= p.price) swept.push({ ...p, side: 'inferior' });
    else if (p.price < price * 0.997) pendingLower.push(p);
  }

  const pools = computeLiquidationPools(price, k1h, k4h, oiUsd);

  // Determinar el Max Pain / Imán de máxima atracción (el pool con mejor relación peso / cercanía)
  const allPools = [
    ...pools.upper.map((p) => ({ ...p, side: 'superior' })),
    ...pools.lower.map((p) => ({ ...p, side: 'inferior' }))
  ];
  const magnet = allPools.reduce((best, cur) => {
    const distCur = Math.abs(cur.price - price) / price;
    const scoreCur = cur.weight / Math.max(0.008, distCur);
    if (!best || scoreCur > best._sc) return { ...cur, _sc: scoreCur };
    return best;
  }, null);

  const upSumM = pools.upper.reduce((acc, p) => acc + (p.estUsdM || 0), 0);
  const loSumM = pools.lower.reduce((acc, p) => acc + (p.estUsdM || 0), 0);
  const oiLabel = oiLive ? `OI: ${fmtEstUsd(oiUsd).replace('~', '')}` : `OI est.: ${fmtEstUsd(oiUsd)}`;
  const fmtPoolTag = (p) => (p && p.estUsdM != null && isFinite(p.estUsdM)) ? ` (${fmtEstUsdM(p.estUsdM)} est.)` : '';

  const slotTag = slot === 'test' ? '🧪 TEST' : slot === 'morning' ? '06:45' : slot === 'afternoon' ? '15:00' : '20:00';
  const lines = [
    `🔥 <b>PUNTOS CALIENTES • BTC</b>  <i>(${slotTag} · ${madrid.timeStr} ES)</i>`,
    `<i>Spot: ${fmtPriceDollar(price)} · ${oiLabel}</i>`,
    `<i>Liquidez est. visible: ⬆️ ${fmtEstUsdM(upSumM)} · ⬇️ ${fmtEstUsdM(loSumM)}</i>`,
    ''
  ];

  if (swept.length) {
    for (const s of swept.slice(0, 2)) {
      lines.push(`✅ <b>${fmtPriceDollar(s.price)} — Recogido</b>${fmtPoolTag(s)}`);
    }
    lines.push(`Bitcoin terminó recogiendo el PC ${swept[0].side} (${fmtPriceDollar(swept[0].price)}), cotizando ahora en torno a los <b>${fmtPriceDollar(price)}</b>.`);
    lines.push('');
  }

  lines.push(`⬆️ <b>Liquidez superior</b>`);
  if (pools.upper.length) {
    for (const p of pools.upper) {
      lines.push(`• <b>${fmtPriceDollar(p.price)}</b> — <b>${fmtEstUsdM(p.estUsdM)}</b> est. · ${p.sizeLabel} ${p.fires}`);
    }
  } else {
    lines.push(`• Sin pools relevantes cercanos por arriba.`);
  }
  lines.push('');

  lines.push(`⬇️ <b>Liquidez inferior</b>`);
  if (pools.lower.length) {
    for (const p of pools.lower) {
      lines.push(`• <b>${fmtPriceDollar(p.price)}</b> — <b>${fmtEstUsdM(p.estUsdM)}</b> est. · ${p.sizeLabel} ${p.fires}`);
    }
  } else {
    lines.push(`• Sin pools relevantes cercanos por abajo.`);
  }
  lines.push('');

  lines.push(`👀 <b>A destacar</b>`);
  if (magnet) {
    const distPct = ((magnet.price - price) / price) * 100;
    const dirTxt = distPct >= 0 ? 'por encima' : 'por debajo';
    lines.push(`Actualmente, el <b>Max Pain (máxima atracción)</b> se encuentra en los <b>${fmtPriceDollar(magnet.price)}</b> (${fmtEstUsdM(magnet.estUsdM)} est., ${distPct >= 0 ? '+' : ''}${distPct.toFixed(1)}% ${dirTxt}), coincidiendo con el PC ${magnet.side} más potente y cercano al precio actual.`);
  }
  if (pendingLower.length) {
    lines.push(`<i>Por debajo seguimos teniendo pendientes los ${pendingLower.map((x) => `${fmtPriceDollar(x.price)}${fmtPoolTag(x)}`).join(' y ')} de la sesión anterior.</i>`);
  }
  if (pendingUpper.length) {
    lines.push(`<i>Por arriba seguimos teniendo pendientes los ${pendingUpper.map((x) => `${fmtPriceDollar(x.price)}${fmtPoolTag(x)}`).join(' y ')} de la sesión anterior.</i>`);
  }
  const histPrev = loadHistory();
  const histNext = appendDayHistory(histPrev, madrid, slot, price, oiUsd, pools, magnet, swept);
  const seqLine = summarizeSequenceShort(histNext);
  if (seqLine) {
    lines.push('');
    lines.push(`🧭 <b>Secuencia multi-día:</b> ${String(seqLine).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}`);
  }
  lines.push('');
  lines.push(`<i>*Volúmenes en $M estimados según el OI de Binance Futures y pivotes recientes (1h/4h).</i>`);

  const ok = await sendTelegramHtml(lines.join('\n'));
  if (!ok) {
    console.warn('[WARN] Telegram falló: se conserva data/liq_hotspots_state.json previo.');
    process.exitCode = 1;
    return;
  }

  // Registrar franja enviada (guardar últimos 10 días) y persistir estado + historial
  const nextSentSlots = Object.assign({}, sentSlots);
  if (slot !== 'test') {
    const arr = Array.isArray(nextSentSlots[madrid.isoDate]) ? nextSentSlots[madrid.isoDate].slice() : [];
    if (!arr.includes(slot)) arr.push(slot);
    nextSentSlots[madrid.isoDate] = arr;
  }
  Object.keys(nextSentSlots).sort().slice(0, Math.max(0, Object.keys(nextSentSlots).length - 10)).forEach((k) => delete nextSentSlots[k]);

  const isScheduledOrBootstrap = (slot !== 'test' && !IS_MANUAL) || !prev.updatedAt;
  if (isScheduledOrBootstrap) {
    saveState({
      lastPrice: Math.round(price),
      upper: pools.upper,
      lower: pools.lower,
      magnet: magnet ? magnet.price : null,
      sentSlots: nextSentSlots,
      updatedAt: new Date().toISOString()
    });
    saveHistory(histNext);
  } else {
    console.log('[INFO] Modo test/manual con estado previo existente: se conserva data/liq_hotspots_state.json para no alterar las franjas programadas.');
  }
}

main().catch((err) => {
  console.error('[FATAL] liq_hotspots_tg:', err);
  process.exit(1);
});
