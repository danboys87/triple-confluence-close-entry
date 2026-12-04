'use strict';

/** Public Bitget spot market data. No API key and no order placement. */

const BASE = 'https://api.bitget.com';
const GRANULARITY_MS = {
  '1min': 60_000,
  '3min': 180_000,
  '5min': 300_000,
  '15min': 900_000,
  '30min': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '6h': 21_600_000,
  '12h': 43_200_000,
  '1Dutc': 86_400_000,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(path) {
  for (let attempt = 0; ; attempt++) {
    let json;
    try {
      const response = await fetch(BASE + path, {
        headers: { accept: 'application/json' },
      });
      json = await response.json();
    } catch (error) {
      if (attempt >= 2) throw error;
      await sleep(700 * (attempt + 1));
      continue;
    }

    if (json.code === '00000') return json.data;
    const error = new Error(json.msg || `Bitget error ${json.code}`);
    error.code = String(json.code);
    const retryable = error.code === '429'
      || /^5/.test(error.code)
      || /too many/i.test(json.msg || '');
    if (!retryable || attempt >= 2) throw error;
    await sleep(700 * (attempt + 1));
  }
}

function mapCandle(row) {
  return {
    time: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5] || 0),
    quoteVolume: Number(row[6] || row[7] || 0),
  };
}

function cleanCandles(rows) {
  const byTime = new Map();
  for (const row of rows || []) {
    const candle = mapCandle(row);
    if ([candle.time, candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)) {
      byTime.set(candle.time, candle);
    }
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

async function ticker(symbol) {
  const data = await get(`/api/v2/spot/market/tickers?symbol=${encodeURIComponent(symbol)}`);
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error(`Ticker ${symbol} tidak ditemukan`);
  return {
    symbol: row.symbol,
    last: Number(row.lastPr),
    ask: Number(row.askPr),
    bid: Number(row.bidPr),
    high24h: Number(row.high24h),
    low24h: Number(row.low24h),
    volumeUsdt: Number(row.usdtVolume || row.quoteVolume || 0),
    time: Number(row.ts || Date.now()),
  };
}

async function tickers(symbols) {
  const out = {};
  for (const symbol of symbols) out[symbol] = await ticker(symbol);
  return out;
}

/**
 * Latest candles, oldest -> newest.
 * By default the still-forming candle is removed. Intrabar mode explicitly
 * asks for it with includeCurrent=true.
 */
async function candles(symbol, granularity = '4h', limit = 600, options = {}) {
  const requestedClosed = Math.max(1, Math.floor(limit));
  // Bitget includes the forming candle in the response. Request one extra
  // bar so callers receive the requested number of closed bars; intrabar
  // callers receive those closed bars plus the forming bar.
  const safeLimit = Math.max(1, Math.min(1000, requestedClosed + 1));
  const query = new URLSearchParams({
    symbol,
    granularity,
    limit: String(safeLimit),
  });
  if (options.endTime) query.set('endTime', String(Math.floor(options.endTime)));
  if (options.startTime) query.set('startTime', String(Math.floor(options.startTime)));
  const rows = await get(`/api/v2/spot/market/candles?${query}`);
  let out = cleanCandles(rows);
  if (!options.includeCurrent) {
    const duration = GRANULARITY_MS[granularity];
    if (duration) out = out.filter((c) => c.time + duration <= Date.now());
    return out.slice(-requestedClosed);
  }
  return out.slice(-(requestedClosed + 1));
}

async function historyCandles(symbol, granularity, endTime, limit = 200) {
  const query = new URLSearchParams({
    symbol,
    granularity,
    endTime: String(Math.floor(endTime)),
    limit: String(Math.max(1, Math.min(200, Math.floor(limit)))),
  });
  const rows = await get(`/api/v2/spot/market/history-candles?${query}`);
  return cleanCandles(rows);
}

/**
 * Fetch a time range by paging backwards. The regular candle endpoint is
 * tried first; the history endpoint is used as a fallback for older chunks.
 */
async function candlesRange(symbol, granularity, startTime, endTime) {
  const duration = GRANULARITY_MS[granularity];
  if (!duration) throw new Error(`Granularity tidak dikenal: ${granularity}`);
  const byTime = new Map();
  let cursor = Math.floor(endTime);
  let guard = 0;

  while (cursor > startTime && guard++ < 200) {
    let chunk = [];
    try {
      chunk = await candles(symbol, granularity, 1000, {
        endTime: cursor,
        includeCurrent: true,
      });
    } catch {
      chunk = [];
    }
    chunk = chunk.filter((c) => c.time < cursor);

    if (!chunk.length) {
      chunk = await historyCandles(symbol, granularity, cursor, 200);
      chunk = chunk.filter((c) => c.time < cursor);
    }
    if (!chunk.length) break;

    for (const candle of chunk) {
      if (candle.time >= startTime && candle.time < endTime) byTime.set(candle.time, candle);
    }
    const oldest = chunk[0].time;
    if (oldest <= startTime) break;
    const nextCursor = oldest;
    if (!(nextCursor < cursor)) break;
    cursor = nextCursor;
    await sleep(60);
  }

  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

async function symbols() {
  const data = await get('/api/v2/spot/public/symbols');
  return (data || []).map((row) => ({
    symbol: row.symbol,
    baseCoin: row.baseCoin,
    quoteCoin: row.quoteCoin,
    status: row.status,
  }));
}

module.exports = {
  GRANULARITY_MS,
  sleep,
  ticker,
  tickers,
  candles,
  candlesRange,
  historyCandles,
  symbols,
};
