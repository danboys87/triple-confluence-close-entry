'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { analyzeCandles, planFromEntry } = require('../triple_strategy');

test('repo ini memakai mode close-entry', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  assert.equal(config.mode, 'close-entry');
  assert.equal(config.timeframe, '4h');
  assert.equal(config.positionSizeUsdt, 100);
  assert.equal(config.strategy.engineLag, 0);
});

test('planFromEntry membuat TP 1R/2R/3R', () => {
  const plan = planFromEntry('BUY', 100, 10, 90, 110, {});
  assert.ok(plan.riskDistance > 0);
  assert.equal(plan.tp1 - plan.entry, plan.riskDistance);
  assert.equal(plan.tp3 - plan.entry, plan.riskDistance * 3);
});

test('analyzeCandles mengembalikan bar dan ages', () => {
  const candles = Array.from({ length: 120 }, (_, i) => {
    const close = 100 + i * 0.1 + Math.sin(i / 5);
    return {
      time: i * 14_400_000,
      open: close - 0.1,
      high: close + 0.5,
      low: close - 0.5,
      close,
      volume: 1,
    };
  });
  const result = analyzeCandles(candles);
  assert.equal(result.bars.length, 120);
  assert.equal(result.latest.bullAges.length, 3);
  assert.equal(result.latest.bearAges.length, 3);
});
