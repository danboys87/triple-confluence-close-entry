'use strict';

/**
 * Triple Confluence paper bot for Bitget spot.
 *
 * PAPER ONLY: this program reads public market data and records virtual
 * positions. It never sends an order to Bitget.
 *
 * Entry modes (config.mode):
 *   close-entry   Analyze closed 4h candles only. If the latest closed bar
 *                 is a BUY signal, open paper at close[1] relative to that
 *                 signal bar (the previous candle close), like the Space
 *                 trade plan/backtest.
 *   intrabar      Append the forming 4h candle and poll it. Engine 3 can
 *                 break structure before the candle closes. If confluence
 *                 first appears, open paper immediately at the live ask/last
 *                 price instead of waiting for the candle close.
 *
 * Both modes are spot long-only by default, use 100 USDT per position, move
 * the stop to entry after TP1, and exit at the effective stop or TP3.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const bg = require('./bitget');
const notify = require('./notify');
const { analyzeCandles, planFromEntry } = require('./triple_strategy');

const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CONFIG_FILE = path.join(ROOT, 'config.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function mergeDeep(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value)
      && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])
      ? mergeDeep(base[key], value)
      : value;
  }
  return out;
}

const fileConfig = readJson(CONFIG_FILE, {});
const envConfig = process.env.CONFIG_JSON ? JSON.parse(process.env.CONFIG_JSON) : {};
const config = mergeDeep(fileConfig, envConfig);
config.mode = config.mode || 'close-entry';
config.timeframe = config.timeframe || '4h';
config.symbols = config.symbols || [];
config.historyBars = config.historyBars || 600;
config.pollSeconds = config.pollSeconds || 30;
config.positionSizeUsdt = config.positionSizeUsdt || 100;
config.maxOpenPositions = config.maxOpenPositions || config.symbols.length || 1;
config.feePct = Number(config.feePct || 0);
config.paperSlipPct = Number(config.paperSlipPct || 0);
config.longOnly = config.longOnly !== false;

const state = {
  positions: [],
  trades: [],
  doneSignals: {},
  scanRows: [],
  lastScanAt: null,
  log: [],
  ...readJson(STATE_FILE, {}),
};

function saveState() {
  const temp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2));
  fs.renameSync(temp, STATE_FILE);
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  state.log.unshift({ time: Date.now(), message });
  state.log = state.log.slice(0, 100);
}

function round(value, digits = 8) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : value;
}

function signalKey(symbol, signal) {
  return `${symbol}:${signal.direction}:${signal.barTime}`;
}

function openPaperPosition(symbol, signal, entryPrice, entryTime, ticker) {
  const plan = config.mode === 'intrabar'
    ? planFromEntry(
      signal.direction,
      entryPrice,
      signal.atr,
      signal.swingLow,
      signal.swingHigh,
      config.strategy,
    )
    : {
      entry: signal.entry,
      riskDistance: signal.riskDistance,
      stopLoss: signal.stopLoss,
      tp1: signal.tp1,
      tp2: signal.tp2,
      tp3: signal.tp3,
      atr: signal.atr,
    };

  if (!plan || !(plan.entry > 0) || !(plan.riskDistance > 0)) return null;
  const sizeUsdt = Number(config.positionSizeUsdt);
  const position = {
    id: `${symbol}-${signal.barTime}-${entryTime}`,
    symbol,
    direction: signal.direction,
    mode: config.mode,
    signalBarTime: signal.barTime,
    previousBarTime: signal.previousBarTime,
    referenceEntry: signal.referenceEntry,
    entryPrice: plan.entry,
    entryTime,
    marketPriceAtOpen: ticker ? (ticker.ask > 0 ? ticker.ask : ticker.last) : null,
    stopLoss: plan.stopLoss,
    initialStopLoss: plan.stopLoss,
    tp1: plan.tp1,
    tp2: plan.tp2,
    tp3: plan.tp3,
    riskDistance: plan.riskDistance,
    atr: plan.atr,
    swingHigh: signal.swingHigh,
    swingLow: signal.swingLow,
    sizeUsdt,
    qty: (sizeUsdt * (1 - config.feePct / 100)) / plan.entry,
    breakeven: false,
    lastPrice: plan.entry,
    lastCheckAt: entryTime,
  };
  state.positions.push(position);
  state.doneSignals[signalKey(symbol, signal)] = entryTime;
  log(
    `OPEN PAPER ${symbol} ${signal.direction} @ ${round(plan.entry)} `
    + `mode=${config.mode} referenceClose[1]=${round(signal.referenceEntry)} `
    + `SL=${round(plan.stopLoss)} TP1=${round(plan.tp1)} TP3=${round(plan.tp3)}`,
  );
  notify.send(
    `OPEN PAPER ${symbol} ${signal.direction}\n`
    + `Mode: ${config.mode}\nEntry: ${round(plan.entry)}\n`
    + `SL: ${round(plan.stopLoss)} | TP1: ${round(plan.tp1)} | TP3: ${round(plan.tp3)}`,
  ).catch(() => {});
  return position;
}

function closePaperPosition(position, exitPrice, exitTime, reason) {
  const slippedExit = reason === 'TP3'
    ? exitPrice
    : exitPrice * (1 - config.paperSlipPct / 100);
  const proceeds = position.qty * slippedExit * (1 - config.feePct / 100);
  const pnlUsdt = proceeds - position.sizeUsdt;
  const riskUsdt = position.sizeUsdt * position.riskDistance / position.entryPrice;
  const trade = {
    ...position,
    exitPrice: slippedExit,
    exitTime,
    reason,
    pnlUsdt: round(pnlUsdt, 4),
    pnlPct: round((pnlUsdt / position.sizeUsdt) * 100, 4),
    r: riskUsdt > 0 ? round(pnlUsdt / riskUsdt, 4) : null,
  };
  state.positions = state.positions.filter((p) => p.id !== position.id);
  state.trades.unshift(trade);
  state.trades = state.trades.slice(0, 1000);
  log(
    `CLOSE PAPER ${position.symbol} @ ${round(slippedExit)} ${reason} `
    + `PnL=${trade.pnlUsdt} USDT (${trade.r}R)`,
  );
  notify.send(
    `CLOSE PAPER ${position.symbol}\nExit: ${round(slippedExit)} (${reason})\n`
    + `PnL: ${trade.pnlUsdt} USDT (${trade.r}R)`,
  ).catch(() => {});
  return trade;
}

async function managePositions() {
  for (const position of [...state.positions]) {
    try {
      const ticker = await bg.ticker(position.symbol);
      const price = ticker.bid > 0 ? ticker.bid : ticker.last;
      position.lastPrice = price;
      position.lastCheckAt = Date.now();

      if (!position.breakeven && price >= position.tp1) {
        position.breakeven = true;
        position.stopLoss = position.entryPrice;
        log(`TP1 ${position.symbol}: stop moved to entry ${round(position.entryPrice)}`);
      }
      if (price <= position.stopLoss) {
        closePaperPosition(
          position,
          price,
          Date.now(),
          position.breakeven ? 'BE' : 'SL',
        );
      } else if (price >= position.tp3) {
        closePaperPosition(position, position.tp3, Date.now(), 'TP3');
      }
    } catch (error) {
      log(`Manage ${position.symbol} gagal: ${error.message}`);
    }
  }
}

function latestBarSignal(analysis) {
  if (!analysis.latest) return null;
  return analysis.signals.find((s) => s.barIndex === analysis.latest.index) || null;
}

async function scanSymbol(symbol) {
  const includeCurrent = config.mode === 'intrabar';
  const candles = await bg.candles(
    symbol,
    config.timeframe,
    config.historyBars,
    { includeCurrent },
  );
  const analysis = analyzeCandles(candles, config.strategy);
  const signal = latestBarSignal(analysis);
  const ticker = await bg.ticker(symbol);
  const latest = analysis.latest;
  const row = {
    symbol,
    mode: config.mode,
    price: ticker.last,
    ask: ticker.ask,
    bid: ticker.bid,
    latestBarTime: latest ? latest.time : null,
    latestBarClose: latest ? latest.candle.close : null,
    rsi: latest ? round(latest.rsi, 2) : null,
    cardwellFast: latest ? round(latest.cardwellFast, 2) : null,
    cardwellSlow: latest ? round(latest.cardwellSlow, 2) : null,
    arsi: latest ? round(latest.arsi, 2) : null,
    arsiMerged: latest ? round(latest.arsiMerged, 2) : null,
    swingHigh: latest ? latest.swingHigh : null,
    swingLow: latest ? latest.swingLow : null,
    bullAges: latest ? latest.bullAges : null,
    bearAges: latest ? latest.bearAges : null,
    signal: signal ? signal.direction : null,
    referenceEntry: signal ? signal.referenceEntry : null,
    action: 'none',
  };

  if (!signal) return row;
  if (config.longOnly && signal.direction !== 'BUY') {
    row.action = 'ignored-sell-long-only';
    return row;
  }
  if (state.doneSignals[signalKey(symbol, signal)]) {
    row.action = 'already-processed';
    return row;
  }
  if (state.positions.some((p) => p.symbol === symbol)) {
    row.action = 'position-already-open';
    state.doneSignals[signalKey(symbol, signal)] = Date.now();
    return row;
  }
  if (state.positions.length >= config.maxOpenPositions) {
    row.action = 'max-open-positions';
    return row;
  }

  const now = Date.now();
  const barDuration = bg.GRANULARITY_MS[config.timeframe] || 14_400_000;
  if (config.mode === 'close-entry') {
    const closedAt = signal.barTime + barDuration;
    const ageMinutes = (now - closedAt) / 60_000;
    if (ageMinutes > Number(config.maxSignalAgeMinutes || 240)) {
      row.action = `signal-too-old-${Math.round(ageMinutes)}m`;
      state.doneSignals[signalKey(symbol, signal)] = now;
      return row;
    }
    const opened = openPaperPosition(symbol, signal, signal.referenceEntry, now, ticker);
    row.action = opened ? 'opened-at-close[1]' : 'open-failed';
    return row;
  }

  // Intrabar: the latest supplied bar must still be forming. Fill at the
  // current ask (fallback last), without waiting for its close.
  if (!(signal.barTime <= now && now < signal.barTime + barDuration)) {
    row.action = 'signal-bar-not-current';
    return row;
  }
  const entryPrice = ticker.ask > 0 ? ticker.ask : ticker.last;
  const opened = openPaperPosition(symbol, signal, entryPrice, now, ticker);
  row.action = opened ? 'opened-intrabar-at-market' : 'open-failed';
  return row;
}

let scanning = false;
async function scanOnce() {
  if (scanning) return state.scanRows;
  scanning = true;
  try {
    await managePositions();
    const rows = [];
    for (const symbol of config.symbols) {
      try {
        rows.push(await scanSymbol(symbol));
      } catch (error) {
        log(`Scan ${symbol} gagal: ${error.message}`);
        rows.push({ symbol, mode: config.mode, action: 'error', error: error.message });
      }
    }
    state.scanRows = rows;
    state.lastScanAt = Date.now();
    saveState();
    return rows;
  } finally {
    scanning = false;
  }
}

function authorized(req, url) {
  const token = process.env.DASHBOARD_TOKEN;
  if (!token) return true;
  return req.headers['x-dashboard-token'] === token
    || url.searchParams.get('token') === token;
}

function startDashboard() {
  const port = Number(process.env.PORT || config.dashboardPort || 3001);
  const htmlFile = path.join(ROOT, 'dashboard.html');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (!authorized(req, url)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized');
      return;
    }
    if (url.pathname === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ config, state }, null, 2));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(htmlFile, 'utf8'));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });
  server.listen(port, () => log(`Dashboard http://localhost:${port} mode=${config.mode}`));
  return server;
}

async function main() {
  const once = process.argv.includes('--once');
  const noDashboard = process.argv.includes('--no-dashboard') || once;
  if (!noDashboard) startDashboard();
  const rows = await scanOnce();
  console.log(JSON.stringify({ mode: config.mode, rows }, null, 2));
  if (once) return;
  setInterval(() => {
    scanOnce().catch((error) => log(`Scan gagal: ${error.message}`));
  }, Math.max(5, Number(config.pollSeconds)) * 1000);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  config,
  state,
  scanOnce,
  scanSymbol,
  openPaperPosition,
  closePaperPosition,
};
