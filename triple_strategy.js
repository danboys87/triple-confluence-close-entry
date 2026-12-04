'use strict';

/**
 * Triple Confluence strategy engine.
 *
 * This is an independent JavaScript implementation of the three-engine model:
 *   1) Cardwell RSI: Kalman fast/slow filters over Wilder RSI(14)
 *   2) Adaptive RSI crossed against the average of its Kalman signal and a
 *      Supertrend calculated on the Adaptive RSI itself
 *   3) Market-structure break through the latest confirmed 5-bar swing
 *
 * Engine 1 and 2 can be reported in two ways through strategy.engineLag:
 *   - engineLag=0 (Space/closed-candle repo): a cross is reported on the
 *     closed bar where it completed.
 *   - engineLag=1 (original/intrabar repo): crosses use [1] versus [2], so
 *     they are reported on the following bar. Engine 3 uses that following
 *     bar's live close and can complete confluence before it closes.
 *
 * The trade-plan reference entry is always close[1] relative to the signal
 * bar. The bot layer decides whether the paper fill uses that reference or
 * the live market price at the intrabar trigger.
 */

const DEFAULT_STRATEGY = {
  rsiLen: 14,
  cardwellFastLen: 9,
  cardwellSlowLen: 45,
  cardwellKalmanQ: 0.001,
  cardwellKalmanR: 0.01,
  arsiLen: 14,
  arsiSignalLen: 14,
  arsiKalmanProcessNoise: 0.01,
  arsiKalmanMeasurementNoise: 0.10,
  supertrendAtrLen: 14,
  supertrendFactor: 2.0,
  swingLen: 5,
  atrLen: 14,
  atrStopMultiple: 1.5,
  structureStopBufferAtr: 0.25,
  rr1: 1,
  rr2: 2,
  rr3: 3,
  confluenceWindow: 5,
  // 0 = Space closed-candle adaptation: crosses are reported on the closed
  // bar where they completed. 1 = original indicator: crosses use [1]/[2]
  // and are reported on the following bar, allowing intrabar structure
  // breaks to complete confluence before that following bar closes.
  engineLag: 0,
};

function mergeStrategy(overrides = {}) {
  return { ...DEFAULT_STRATEGY, ...(overrides || {}) };
}

function finiteNumber(value, fallback = NaN) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeCandles(candles) {
  return (candles || [])
    .map((c) => ({
      time: finiteNumber(c.time),
      open: finiteNumber(c.open),
      high: finiteNumber(c.high),
      low: finiteNumber(c.low),
      close: finiteNumber(c.close),
      volume: finiteNumber(c.volume, 0),
    }))
    .filter((c) => [c.time, c.open, c.high, c.low, c.close].every(Number.isFinite))
    .sort((a, b) => a.time - b.time);
}

function rollingHighest(values, length, index) {
  let out = -Infinity;
  for (let i = Math.max(0, index - length + 1); i <= index; i++) out = Math.max(out, values[i]);
  return out;
}

function rollingLowest(values, length, index) {
  let out = Infinity;
  for (let i = Math.max(0, index - length + 1); i <= index; i++) out = Math.min(out, values[i]);
  return out;
}

function makeTradePlan(direction, entry, atr, swingLow, swingHigh, cfg) {
  if (!(entry > 0) || !(atr > 0)) return null;
  const capDistance = atr * cfg.atrStopMultiple;
  let riskDistance = capDistance;

  if (direction === 'BUY' && Number.isFinite(swingLow)) {
    const structureDistance = entry - (swingLow - atr * cfg.structureStopBufferAtr);
    if (structureDistance > 0) riskDistance = Math.min(structureDistance, capDistance);
  }
  if (direction === 'SELL' && Number.isFinite(swingHigh)) {
    const structureDistance = (swingHigh + atr * cfg.structureStopBufferAtr) - entry;
    if (structureDistance > 0) riskDistance = Math.min(structureDistance, capDistance);
  }
  if (!(riskDistance > 0)) return null;

  const sign = direction === 'BUY' ? 1 : -1;
  return {
    entry,
    riskDistance,
    stopLoss: entry - sign * riskDistance,
    tp1: entry + sign * riskDistance * cfg.rr1,
    tp2: entry + sign * riskDistance * cfg.rr2,
    tp3: entry + sign * riskDistance * cfg.rr3,
    atr,
  };
}

/**
 * Recalculate the same stop-distance logic around an actual paper fill.
 * Used by the intrabar repo, where the fill is the live trigger price rather
 * than the indicator's close[1] reference entry.
 */
function planFromEntry(direction, entry, atr, swingLow, swingHigh, overrides = {}) {
  return makeTradePlan(direction, entry, atr, swingLow, swingHigh, mergeStrategy(overrides));
}

function analyzeCandles(inputCandles, overrides = {}) {
  const cfg = mergeStrategy(overrides);
  const candles = normalizeCandles(inputCandles);
  const n = candles.length;
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);

  const rsi = new Array(n).fill(50);
  const cardwellFast = new Array(n).fill(NaN);
  const cardwellSlow = new Array(n).fill(NaN);
  const atr = new Array(n).fill(NaN);
  const arsi = new Array(n).fill(50);
  const arsiSignal = new Array(n).fill(NaN);
  const arsiSupertrend = new Array(n).fill(NaN);
  const arsiMerged = new Array(n).fill(NaN);

  // Wilder RSI and the two Cardwell Kalman filters. The Kalman covariance
  // updates from bar 0, while the estimates are seeded at the first RSI bar.
  let avgUp = NaN;
  let avgDown = NaN;
  let fastP = 1;
  let slowP = 1;
  let fastX = NaN;
  let slowX = NaN;

  for (let i = 0; i < n; i++) {
    const up = i === 0 ? 0 : Math.max(closes[i] - closes[i - 1], 0);
    const down = i === 0 ? 0 : Math.max(closes[i - 1] - closes[i], 0);

    if (i === cfg.rsiLen) {
      let sumUp = 0;
      let sumDown = 0;
      for (let j = i - cfg.rsiLen + 1; j <= i; j++) {
        sumUp += Math.max(closes[j] - closes[j - 1], 0);
        sumDown += Math.max(closes[j - 1] - closes[j], 0);
      }
      avgUp = sumUp / cfg.rsiLen;
      avgDown = sumDown / cfg.rsiLen;
    } else if (i > cfg.rsiLen) {
      avgUp = (avgUp * (cfg.rsiLen - 1) + up) / cfg.rsiLen;
      avgDown = (avgDown * (cfg.rsiLen - 1) + down) / cfg.rsiLen;
    }

    if (i >= cfg.rsiLen) {
      if (avgDown === 0) rsi[i] = 100;
      else if (avgUp === 0) rsi[i] = 0;
      else rsi[i] = 100 - 100 / (1 + avgUp / avgDown);
    }

    const fastK = fastP / (fastP + cfg.cardwellKalmanR);
    const slowK = slowP / (
      slowP + cfg.cardwellKalmanR * (cfg.cardwellSlowLen / cfg.cardwellFastLen)
    );
    if (i === cfg.rsiLen) {
      fastX = rsi[i];
      slowX = rsi[i];
    } else if (i > cfg.rsiLen) {
      fastX += fastK * (rsi[i] - fastX);
      slowX += slowK * (rsi[i] - slowX);
    }
    if (i >= cfg.rsiLen) {
      cardwellFast[i] = fastX;
      cardwellSlow[i] = slowX;
    }
    fastP = (1 - fastK) * fastP + cfg.cardwellKalmanQ;
    slowP = (1 - slowK) * slowP + cfg.cardwellKalmanQ;
  }

  // Wilder ATR. atr[i] is the ATR ending at bar i; trade plans use atr[i-1].
  let atrValue = NaN;
  for (let i = 0; i < n; i++) {
    const trueRange = i === 0
      ? highs[i] - lows[i]
      : Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1]),
      );
    if (i === cfg.atrLen - 1) {
      let sum = 0;
      for (let j = 0; j <= i; j++) {
        sum += j === 0
          ? highs[j] - lows[j]
          : Math.max(
            highs[j] - lows[j],
            Math.abs(highs[j] - closes[j - 1]),
            Math.abs(lows[j] - closes[j - 1]),
          );
      }
      atrValue = sum / cfg.atrLen;
    } else if (i >= cfg.atrLen) {
      atrValue = (atrValue * (cfg.atrLen - 1) + trueRange) / cfg.atrLen;
    }
    if (i >= cfg.atrLen - 1) atr[i] = atrValue;
  }

  // Adaptive RSI.
  const arsiDiff = new Array(n).fill(0);
  const arsiUpper = new Array(n).fill(NaN);
  const arsiLower = new Array(n).fill(NaN);
  let arsiNum = NaN;
  let arsiDen = NaN;

  for (let i = 0; i < n; i++) {
    arsiUpper[i] = rollingHighest(closes, cfg.arsiLen, i);
    arsiLower[i] = rollingLowest(closes, cfg.arsiLen, i);
    const range = arsiUpper[i] - arsiLower[i];

    if (i === 0) arsiDiff[i] = 0;
    else if (i >= cfg.arsiLen && arsiUpper[i] > arsiUpper[i - 1]) arsiDiff[i] = range;
    else if (i >= cfg.arsiLen && arsiLower[i] < arsiLower[i - 1]) arsiDiff[i] = -range;
    else arsiDiff[i] = closes[i] - closes[i - 1];

    if (i === cfg.arsiLen) {
      let sum = 0;
      let sumAbs = 0;
      for (let j = i - cfg.arsiLen + 1; j <= i; j++) {
        sum += arsiDiff[j];
        sumAbs += Math.abs(arsiDiff[j]);
      }
      arsiNum = sum / cfg.arsiLen;
      arsiDen = sumAbs / cfg.arsiLen;
    } else if (i > cfg.arsiLen) {
      arsiNum = (arsiNum * (cfg.arsiLen - 1) + arsiDiff[i]) / cfg.arsiLen;
      arsiDen = (arsiDen * (cfg.arsiLen - 1) + Math.abs(arsiDiff[i])) / cfg.arsiLen;
    }

    if (i >= cfg.arsiLen) arsi[i] = arsiDen === 0 ? 50 : (arsiNum / arsiDen) * 50 + 50;
  }

  // Kalman signal for ARSI. Its covariance also starts updating at bar 0.
  let arsiCov = 1;
  let arsiEstimate = NaN;
  for (let i = 0; i < n; i++) {
    arsiCov += cfg.arsiKalmanProcessNoise;
    const gain = arsiCov / (arsiCov + cfg.arsiKalmanMeasurementNoise);
    if (i === cfg.arsiLen) arsiEstimate = arsi[i];
    else if (i > cfg.arsiLen) arsiEstimate += gain * (arsi[i] - arsiEstimate);
    if (i >= cfg.arsiLen) arsiSignal[i] = arsiEstimate;
    arsiCov = (1 - gain) * arsiCov;
  }

  // Supertrend calculated on ARSI movement, then merged with Kalman signal.
  const supertrendStart = cfg.arsiLen + cfg.supertrendAtrLen;
  let arsiAtr = NaN;
  let trendUp = true;
  let supertrendLine = NaN;
  for (let i = 0; i < n; i++) {
    const move = i === 0 ? 0 : Math.abs(arsi[i] - arsi[i - 1]);
    if (i === supertrendStart) {
      let sum = 0;
      for (let j = i - cfg.supertrendAtrLen + 1; j <= i; j++) {
        sum += Math.abs(arsi[j] - arsi[j - 1]);
      }
      arsiAtr = sum / cfg.supertrendAtrLen;
      supertrendLine = arsi[i] + cfg.supertrendFactor * arsiAtr;
      trendUp = true;
    } else if (i > supertrendStart) {
      arsiAtr = (arsiAtr * (cfg.supertrendAtrLen - 1) + move) / cfg.supertrendAtrLen;
      const upperBand = arsi[i] + cfg.supertrendFactor * arsiAtr;
      const lowerBand = arsi[i] - cfg.supertrendFactor * arsiAtr;
      const previousLine = supertrendLine;
      if (arsi[i] > previousLine) trendUp = true;
      else if (arsi[i] < previousLine) trendUp = false;
      supertrendLine = trendUp
        ? Math.max(lowerBand, previousLine)
        : Math.min(upperBand, previousLine);
    }
    if (i >= supertrendStart) arsiSupertrend[i] = supertrendLine;
    if (Number.isFinite(arsiSignal[i])) {
      arsiMerged[i] = Number.isFinite(arsiSupertrend[i])
        ? (arsiSignal[i] + arsiSupertrend[i]) / 2
        : arsiSignal[i];
    }
  }

  const bars = [];
  const signals = [];

  let lastSwingHigh = NaN;
  let lastSwingHighBar = -1;
  let lastSwingLow = NaN;
  let lastSwingLowBar = -1;
  let processedSwingHighBar = -1;
  let processedSwingLowBar = -1;

  const ages = {
    bull: [9999, 9999, 9999],
    bear: [9999, 9999, 9999],
  };
  let previousBullConfluence = false;
  let previousBearConfluence = false;

  for (let i = 0; i < n; i++) {
    // Space mode (engineLag=0) reports a cross on the closed bar where it
    // completed. Original/intrabar mode (engineLag=1) reports the cross
    // completed on bar i-1 when evaluating bar i, matching [1] versus [2].
    const crossIndex = i - cfg.engineLag;
    const engine1Bull = crossIndex >= cfg.rsiLen + 1
      && cardwellFast[crossIndex] > cardwellSlow[crossIndex]
      && cardwellFast[crossIndex - 1] <= cardwellSlow[crossIndex - 1];
    const engine1Bear = crossIndex >= cfg.rsiLen + 1
      && cardwellFast[crossIndex] < cardwellSlow[crossIndex]
      && cardwellFast[crossIndex - 1] >= cardwellSlow[crossIndex - 1];

    const engine2Bull = crossIndex >= cfg.arsiLen + 1
      && arsi[crossIndex] > arsiMerged[crossIndex]
      && arsi[crossIndex - 1] <= arsiMerged[crossIndex - 1];
    const engine2Bear = crossIndex >= cfg.arsiLen + 1
      && arsi[crossIndex] < arsiMerged[crossIndex]
      && arsi[crossIndex - 1] >= arsiMerged[crossIndex - 1];

    // A pivot at i-swingLen is confirmed by the bars on both sides. The
    // latest bar may still be forming in intrabar mode, exactly as a live
    // chart would evaluate it.
    if (i >= cfg.swingLen * 2) {
      const pivot = i - cfg.swingLen;
      let rightHigh = -Infinity;
      let leftHigh = -Infinity;
      let rightLow = Infinity;
      let leftLow = Infinity;
      for (let j = pivot + 1; j <= i; j++) {
        rightHigh = Math.max(rightHigh, highs[j]);
        rightLow = Math.min(rightLow, lows[j]);
      }
      for (let j = pivot - cfg.swingLen; j < pivot; j++) {
        leftHigh = Math.max(leftHigh, highs[j]);
        leftLow = Math.min(leftLow, lows[j]);
      }
      if (highs[pivot] > rightHigh && highs[pivot] >= leftHigh) {
        lastSwingHigh = highs[pivot];
        lastSwingHighBar = pivot;
      }
      if (lows[pivot] < rightLow && lows[pivot] <= leftLow) {
        lastSwingLow = lows[pivot];
        lastSwingLowBar = pivot;
      }
    }

    let engine3Bull = false;
    let engine3Bear = false;
    if (
      Number.isFinite(lastSwingHigh)
      && closes[i] > lastSwingHigh
      && lastSwingHighBar !== processedSwingHighBar
    ) {
      engine3Bull = true;
      processedSwingHighBar = lastSwingHighBar;
    }
    if (
      Number.isFinite(lastSwingLow)
      && closes[i] < lastSwingLow
      && lastSwingLowBar !== processedSwingLowBar
    ) {
      engine3Bear = true;
      processedSwingLowBar = lastSwingLowBar;
    }

    const bullEvents = [engine1Bull, engine2Bull, engine3Bull];
    const bearEvents = [engine1Bear, engine2Bear, engine3Bear];
    for (let k = 0; k < 3; k++) {
      ages.bull[k] = bullEvents[k] ? 0 : ages.bull[k] + 1;
      ages.bear[k] = bearEvents[k] ? 0 : ages.bear[k] + 1;
    }

    const bullConfluence = ages.bull.every((age) => age <= cfg.confluenceWindow);
    const bearConfluence = ages.bear.every((age) => age <= cfg.confluenceWindow);
    const longSignal = i > 0 && bullConfluence && !previousBullConfluence;
    const shortSignal = i > 0 && bearConfluence && !previousBearConfluence;

    const atrPrevious = i > 0 ? atr[i - 1] : NaN;
    const referenceEntry = i > 0 ? closes[i - 1] : NaN;

    const bar = {
      index: i,
      time: candles[i].time,
      candle: candles[i],
      rsi: rsi[i],
      cardwellFast: cardwellFast[i],
      cardwellSlow: cardwellSlow[i],
      arsi: arsi[i],
      arsiSignal: arsiSignal[i],
      arsiSupertrend: arsiSupertrend[i],
      arsiMerged: arsiMerged[i],
      atr: atr[i],
      atrPrevious,
      swingHigh: lastSwingHigh,
      swingHighBar: lastSwingHighBar,
      swingLow: lastSwingLow,
      swingLowBar: lastSwingLowBar,
      engineBull: bullEvents,
      engineBear: bearEvents,
      bullAges: [...ages.bull],
      bearAges: [...ages.bear],
      bullConfluence,
      bearConfluence,
      longSignal,
      shortSignal,
    };
    bars.push(bar);

    if (longSignal || shortSignal) {
      const direction = longSignal ? 'BUY' : 'SELL';
      const plan = makeTradePlan(
        direction,
        referenceEntry,
        atrPrevious,
        lastSwingLow,
        lastSwingHigh,
        cfg,
      );
      if (plan) {
        signals.push({
          direction,
          barIndex: i,
          barTime: candles[i].time,
          previousBarTime: candles[i - 1].time,
          referenceEntry,
          entry: plan.entry,
          riskDistance: plan.riskDistance,
          stopLoss: plan.stopLoss,
          tp1: plan.tp1,
          tp2: plan.tp2,
          tp3: plan.tp3,
          atr: atrPrevious,
          swingHigh: lastSwingHigh,
          swingHighBar: lastSwingHighBar,
          swingLow: lastSwingLow,
          swingLowBar: lastSwingLowBar,
          bullAges: [...ages.bull],
          bearAges: [...ages.bear],
        });
      }
    }

    previousBullConfluence = bullConfluence;
    previousBearConfluence = bearConfluence;
  }

  return {
    config: cfg,
    candles,
    bars,
    signals,
    latest: bars.length ? bars[bars.length - 1] : null,
    latestSignal: signals.length ? signals[signals.length - 1] : null,
  };
}

module.exports = {
  DEFAULT_STRATEGY,
  mergeStrategy,
  analyzeCandles,
  planFromEntry,
};
