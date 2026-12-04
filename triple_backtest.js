'use strict';

/**
 * Backtest for the two entry modes.
 *
 * close-entry:
 *   Signals are evaluated on closed 4h candles. Entry is close[1] relative
 *   to the signal bar, and SL/TP checking starts on the signal candle. This
 *   matches the Space trade-plan/backtest convention.
 *
 * intrabar:
 *   Each 4h candle is replayed through its 15-minute sub-candles. The
 *   forming 4h candle is appended to the closed history and checked at every
 *   15-minute close. The first intrabar confluence opens inside that
 *   sub-candle, estimated at the swing-break level when applicable. The live
 *   bot polls every 30 seconds, so its fill can differ.
 *
 * Both modes: Bitget spot, long-only, one position per symbol, 100 USDT by
 * default, TP1 moves SL to entry, exit at SL/BE or TP3.
 */

const fs = require('fs');
const path = require('path');
const bg = require('./bitget');
const { analyzeCandles, planFromEntry } = require('./triple_strategy');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

function argValue(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function round(value, digits = 4) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : value;
}

function tradePnl(entry, exit, riskDistance, reason) {
  const size = Number(config.positionSizeUsdt || 100);
  const fee = Number(config.feePct || 0) / 100;
  const slip = reason === 'TP3' ? 0 : Number(config.paperSlipPct || 0) / 100;
  const qty = size * (1 - fee) / entry;
  const pnlUsdt = qty * exit * (1 - slip) * (1 - fee) - size;
  const riskUsdt = size * riskDistance / entry;
  return {
    pnlUsdt: round(pnlUsdt, 4),
    r: riskUsdt > 0 ? round(pnlUsdt / riskUsdt, 4) : null,
  };
}

async function fetchMainCandles(symbol, bars) {
  if (bars <= 1000) {
    const candles = await bg.candles(symbol, config.timeframe || '4h', bars);
    return candles.slice(-bars);
  }
  const duration = bg.GRANULARITY_MS[config.timeframe || '4h'];
  const end = Math.floor(Date.now() / duration) * duration;
  const start = end - bars * duration;
  const candles = await bg.candlesRange(symbol, config.timeframe || '4h', start, end);
  return candles.slice(-bars);
}

function simulateCloseEntry(symbol, candles) {
  const analysis = analyzeCandles(candles, config.strategy);
  const trades = [];
  let busyUntilBar = -1;

  for (const signal of analysis.signals) {
    if (signal.direction !== 'BUY') continue;
    if (signal.barIndex <= busyUntilBar) continue;

    let stopLoss = signal.stopLoss;
    let breakeven = false;
    let exit = null;

    for (let i = signal.barIndex; i < candles.length; i++) {
      const candle = candles[i];
      if (candle.low <= stopLoss) {
        exit = {
          barIndex: i,
          time: candle.time + bg.GRANULARITY_MS[config.timeframe || '4h'],
          price: stopLoss,
          reason: breakeven ? 'BE' : 'SL',
        };
        break;
      }
      if (candle.high >= signal.tp3) {
        exit = {
          barIndex: i,
          time: candle.time + bg.GRANULARITY_MS[config.timeframe || '4h'],
          price: signal.tp3,
          reason: 'TP3',
        };
        break;
      }
      if (!breakeven && candle.high >= signal.tp1) {
        breakeven = true;
        stopLoss = signal.entry;
      }
    }

    const last = candles[candles.length - 1];
    const exitPrice = exit ? exit.price : last.close;
    const reason = exit ? exit.reason : 'OPEN';
    const pnl = tradePnl(signal.entry, exitPrice, signal.riskDistance, reason);
    trades.push({
      symbol,
      mode: 'close-entry',
      signalBarTime: signal.barTime,
      entryTime: signal.barTime,
      referenceEntry: signal.referenceEntry,
      entryPrice: signal.entry,
      stopLoss: signal.stopLoss,
      tp1: signal.tp1,
      tp2: signal.tp2,
      tp3: signal.tp3,
      exitTime: exit ? exit.time : last.time + bg.GRANULARITY_MS[config.timeframe || '4h'],
      exitPrice,
      reason,
      ...pnl,
    });
    busyUntilBar = exit ? exit.barIndex : candles.length;
  }
  return trades;
}

async function simulateIntrabar(symbol, candles, subbarGranularity) {
  const duration = bg.GRANULARITY_MS[config.timeframe || '4h'];
  const start = candles[0].time;
  const end = candles[candles.length - 1].time + duration;
  const subbars = await bg.candlesRange(symbol, subbarGranularity, start, end);
  const byBucket = new Map();
  for (const subbar of subbars) {
    const bucket = Math.floor(subbar.time / duration) * duration;
    if (!byBucket.has(bucket)) byBucket.set(bucket, []);
    byBucket.get(bucket).push(subbar);
  }

  const trades = [];
  const processedSignalBars = new Set();
  let position = null;

  // Engine 1/2 ages for a forming bar are already known from closed bars
  // because intrabar mode uses lagged crosses. Only bars where both ages are
  // inside the confluence window can possibly produce a BUY signal; this
  // avoids re-running the full indicator for every 15-minute sub-candle.
  const closedAnalysis = analyzeCandles(candles, config.strategy);
  const candidateBars = new Set(
    closedAnalysis.bars
      .filter((bar) => bar.bullAges[0] <= (config.strategy.confluenceWindow || 5)
        && bar.bullAges[1] <= (config.strategy.confluenceWindow || 5))
      .map((bar) => bar.index),
  );

  function finishPosition(exitPrice, exitTime, reason) {
    const pnl = tradePnl(
      position.entryPrice,
      exitPrice,
      position.riskDistance,
      reason,
    );
    trades.push({ ...position, exitPrice, exitTime, reason, ...pnl });
    position = null;
  }

  for (let i = 0; i < candles.length; i++) {
    const main = candles[i];
    const bucketSubbars = (byBucket.get(main.time) || [])
      .sort((a, b) => a.time - b.time);
    let progressiveHigh = main.open;
    let progressiveLow = main.open;

    for (let subbarIndex = 0; subbarIndex < bucketSubbars.length; subbarIndex++) {
      const subbar = bucketSubbars[subbarIndex];
      progressiveHigh = Math.max(progressiveHigh, subbar.high);
      progressiveLow = Math.min(progressiveLow, subbar.low);

      if (position && subbar.time > position.entrySubbarTime) {
        if (subbar.low <= position.stopLoss) {
          finishPosition(
            position.stopLoss,
            subbar.time + bg.GRANULARITY_MS[subbarGranularity],
            position.breakeven ? 'BE' : 'SL',
          );
        } else if (subbar.high >= position.tp3) {
          finishPosition(
            position.tp3,
            subbar.time + bg.GRANULARITY_MS[subbarGranularity],
            'TP3',
          );
        } else if (!position.breakeven && subbar.high >= position.tp1) {
          position.breakeven = true;
          position.stopLoss = position.entryPrice;
        }
      }

      if (position || i < 60 || processedSignalBars.has(i) || !candidateBars.has(i)) continue;

      const forming = {
        time: main.time,
        open: main.open,
        high: progressiveHigh,
        low: progressiveLow,
        close: subbar.close,
        volume: subbar.volume,
      };
      const analysis = analyzeCandles(
        [...candles.slice(0, i), forming],
        config.strategy,
      );
      const signal = analysis.signals.find(
        (s) => s.barIndex === analysis.latest.index && s.direction === 'BUY',
      );
      if (!signal) continue;

      processedSignalBars.add(i);
      // The live bot polls every 30 seconds. Approximate that fill inside
      // the 15-minute sub-candle: at the swing-break level when structure
      // breaks during the sub-candle, at the open when confluence was
      // already complete at the 4h bar open, otherwise at the sub-close.
      let entryPrice = subbar.close;
      if (
        signal.bullAges[2] === 0
        && Number.isFinite(signal.swingHigh)
        && subbar.open <= signal.swingHigh
        && subbar.close > signal.swingHigh
      ) {
        entryPrice = signal.swingHigh * 1.0001;
      } else if (subbarIndex === 0) {
        entryPrice = subbar.open;
      }
      const plan = planFromEntry(
        'BUY',
        entryPrice,
        signal.atr,
        signal.swingLow,
        signal.swingHigh,
        config.strategy,
      );
      if (!plan) continue;
      position = {
        symbol,
        mode: 'intrabar',
        signalBarTime: signal.barTime,
        entryTime: subbar.time + bg.GRANULARITY_MS[subbarGranularity],
        entrySubbarTime: subbar.time,
        referenceEntry: signal.referenceEntry,
        entryPrice,
        stopLoss: plan.stopLoss,
        initialStopLoss: plan.stopLoss,
        tp1: plan.tp1,
        tp2: plan.tp2,
        tp3: plan.tp3,
        riskDistance: plan.riskDistance,
        breakeven: false,
      };
    }
  }

  if (position) {
    const last = candles[candles.length - 1];
    finishPosition(last.close, last.time + duration, 'OPEN');
  }
  return trades;
}

function summarize(trades) {
  const closed = trades.filter((t) => t.reason !== 'OPEN');
  const wins = closed.filter((t) => t.r > 0).length;
  const losses = closed.filter((t) => t.r < 0).length;
  const breakeven = closed.filter((t) => t.r === 0).length;
  const totalR = closed.reduce((sum, t) => sum + t.r, 0);
  const grossWinR = closed.filter((t) => t.r > 0).reduce((sum, t) => sum + t.r, 0);
  const grossLossR = Math.abs(closed.filter((t) => t.r < 0).reduce((sum, t) => sum + t.r, 0));
  return {
    trades: trades.length,
    closed: closed.length,
    open: trades.length - closed.length,
    wins,
    losses,
    breakeven,
    totalR: round(totalR, 4),
    avgR: closed.length ? round(totalR / closed.length, 4) : 0,
    winRateExcludingBreakevenPct: wins + losses
      ? round((wins / (wins + losses)) * 100, 2)
      : 0,
    profitFactor: grossLossR ? round(grossWinR / grossLossR, 4) : null,
    totalPnlUsdt: round(closed.reduce((sum, t) => sum + t.pnlUsdt, 0), 4),
  };
}

async function main() {
  const bars = Math.max(100, Number(argValue('bars', config.historyBars || 600)));
  const mode = argValue('mode', config.mode || 'close-entry');
  const subbar = argValue('subbar', '15min');
  const symbols = argValue('symbols', (config.symbols || []).join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .map((s) => (s.endsWith('USDT') ? s : `${s}USDT`));

  const perSymbolResults = await Promise.all(symbols.map(async (symbol) => {
    const candles = await fetchMainCandles(symbol, bars);
    const trades = mode === 'intrabar'
      ? await simulateIntrabar(symbol, candles, subbar)
      : simulateCloseEntry(symbol, candles);
    console.error(`${symbol}: ${candles.length} candle, ${trades.length} trade`);
    return { symbol, candles: candles.length, trades };
  }));
  const allTrades = [];
  const perSymbol = {};
  for (const result of perSymbolResults) {
    perSymbol[result.symbol] = {
      candles: result.candles,
      ...summarize(result.trades),
    };
    allTrades.push(...result.trades);
  }

  const result = {
    mode,
    timeframe: config.timeframe || '4h',
    bars,
    subbar: mode === 'intrabar' ? subbar : null,
    symbols,
    summary: summarize(allTrades),
    perSymbol,
    trades: allTrades,
  };

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Mode: ${result.mode} | timeframe ${result.timeframe} | bars ${bars}`);
  console.log(JSON.stringify(result.summary, null, 2));
  console.log('Per symbol:');
  for (const [symbol, row] of Object.entries(perSymbol)) {
    console.log(
      `${symbol}: trades=${row.trades} W/L/BE=${row.wins}/${row.losses}/${row.breakeven} `
      + `totalR=${row.totalR} PnL=${row.totalPnlUsdt} USDT`,
    );
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { simulateCloseEntry, simulateIntrabar, summarize };
