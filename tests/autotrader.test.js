const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { aggregateFiveMinuteCandles } = require('../candleUtils');
const { setLeverageIfPossible, buildExitOrderParams, buildSlTpOrders, extractPositionForSymbol, parsePositionEntryPrice, parsePositionQty, getNextTrailingStopPrice, getScaledPositionQty, getTradingLockoutReason, summarizeBlockedTrades, calculateTradeProximity, getWatWindowStart, getFiveHourRange, evaluateFiveHourMarket, evaluateMarketGateAtTime, isRangingMarket, evaluateRangeState, loadRangeStateStore, saveRangeStateStore, getSignal, getSignalAnalysis } = require('../autotrader');
const { buildClosePositionOrder } = require('../closeAllTrades');

function makeRangeCandles(firstHigh, firstLow, secondHigh = firstHigh, secondLow = firstLow) {
  const baseHigh = Math.min(firstHigh, secondHigh) - 100;
  const baseLow = Math.max(firstLow, secondLow) + 100;
  const candle = (time, high, low) => ({ time, high, low, close: (high + low) / 2 });

  return [
    candle(1, firstHigh - 100, baseLow),
    candle(2, firstHigh, baseLow + 50),
    candle(3, baseHigh, baseLow),
    candle(4, baseHigh - 50, firstLow),
    candle(5, baseHigh, baseLow),
    candle(6, secondHigh, baseLow + 50),
    candle(7, secondHigh - 100, baseLow),
    candle(8, secondHigh - 150, secondLow),
    candle(9, secondHigh - 100, baseLow),
  ];
}

test('returns true when leverage is already set and API reports unchanged', async () => {
  const result = await setLeverageIfPossible(async () => {
    const err = new Error('leverage not modified');
    err.response = { data: { retCode: 110043 } };
    throw err;
  });

  assert.equal(result, true);
});

test('returns true when leverage update succeeds', async () => {
  const result = await setLeverageIfPossible(async () => ({ ok: true }));

  assert.equal(result, true);
});

test('builds v5-compatible take-profit params for a long position', () => {
  const params = buildExitOrderParams('BUY', 100.1234, 0.001, 'TP');

  assert.equal(params.orderType, 'Limit');
  assert.equal(params.side, 'Sell');
  assert.equal(params.triggerPrice, '100.12');
  assert.equal(params.triggerDirection, 1);
  assert.equal(params.reduceOnly, true);
  assert.equal(params.closeOnTrigger, true);
  assert.equal(params.timeInForce, 'GTC');
});

test('builds v5-compatible stop-loss params for a long position', () => {
  const params = buildExitOrderParams('BUY', 99.8765, 0.001, 'SL');

  assert.equal(params.orderType, 'Market');
  assert.equal(params.side, 'Sell');
  assert.equal(params.triggerPrice, '99.88');
  assert.equal(params.triggerDirection, 2);
  assert.equal(params.reduceOnly, true);
  assert.equal(params.closeOnTrigger, true);
  assert.equal(params.basePrice, '99.88');
});

test('builds sell-side TP/SL orders for a short trade', () => {
  const orderSet = buildSlTpOrders({ side: 'SELL', entryPrice: 100, qty: 0.5, tpPercent: 0.017, slPercent: 0.009 });

  assert.equal(orderSet.tp, 98.3);
  assert.equal(orderSet.sl, 100.9);
  assert.equal(orderSet.tpOrder.side, 'Buy');
  assert.equal(orderSet.slOrder.side, 'Buy');
});

test('reads Bybit v5 camelCase entryPrice and position size fields', () => {
  const positionInfo = {
    list: [
      { symbol: 'BTCUSDT', entryPrice: '63100.5', size: '0.002' },
      { symbol: 'ETHUSDT', entryPrice: '2000', size: '1' },
    ],
  };

  const position = extractPositionForSymbol(positionInfo, 'BTCUSDT');

  assert.equal(parsePositionEntryPrice(position), 63100.5);
  assert.equal(parsePositionQty(position), 0.002);
});

test('keeps long trailing stops from moving backward after a price pullback', () => {
  const priorStop = 64640;
  const nextStop = getNextTrailingStopPrice('BUY', 64790, 200, priorStop);

  assert.equal(nextStop, 64640);
});

test('keeps short trailing stops from moving backward after a price bounce', () => {
  const priorStop = 64620;
  const nextStop = getNextTrailingStopPrice('SELL', 64600, 200, priorStop);

  assert.equal(nextStop, 64620);
});

test('moves a long stop only in the profit direction', () => {
  const stop = getNextTrailingStopPrice('BUY', 64830, 200, 64640);
  assert.equal(stop, 64640);
  const betterStop = getNextTrailingStopPrice('BUY', 64950, 200, 64640);
  assert.equal(betterStop, 64750);
});

test('waits for at least 100 points of profit before moving the trailing stop', () => {
  const buyNoMove = getNextTrailingStopPrice('BUY', 60650, 200, 60400);
  const buyMove = getNextTrailingStopPrice('BUY', 60700, 200, 60400);
  const shortNoMove = getNextTrailingStopPrice('SELL', 60350, 200, 60500);
  const shortMove = getNextTrailingStopPrice('SELL', 60150, 200, 60500);

  assert.equal(buyNoMove, 60400);
  assert.equal(buyMove, 60500);
  assert.equal(shortNoMove, 60500);
  assert.equal(shortMove, 60350);
});

test('starts a range when both swing spans are at least 1200 and high/low pairs are within 800', () => {
  assert.equal(isRangingMarket(makeRangeCandles(2000, 800, 2800, 1600)), true);
  assert.equal(isRangingMarket(makeRangeCandles(2000, 801, 2800, 1601)), false);
  assert.equal(isRangingMarket(makeRangeCandles(2000, 500, 2801, 1300)), false);
  assert.equal(isRangingMarket(makeRangeCandles(3000, 500, 3000, 1301)), false);
});

test('keeps a detected range active until price breaks 400 points beyond either boundary', () => {
  const candles = makeRangeCandles(2000, 500);
  const entered = evaluateRangeState(candles, 2200);
  assert.equal(entered.isRanging, true);
  assert.equal(entered.state.activeRange.high.price, 2000);
  assert.equal(entered.state.activeRange.low.price, 500);

  const held = evaluateRangeState(candles, 2350, entered.state);
  assert.equal(held.isRanging, true);
  assert.equal(held.state.activeRange.id, entered.state.activeRange.id);

  const upperBreakout = evaluateRangeState(candles, 2400, held.state);
  assert.equal(upperBreakout.isRanging, false);
  assert.equal(upperBreakout.breakoutSide, 'above');

  const notRearmed = evaluateRangeState(candles, 2200, upperBreakout.state);
  assert.equal(notRearmed.isRanging, false);

  const lowerBreakout = evaluateRangeState(candles, 100, entered.state);
  assert.equal(lowerBreakout.isRanging, false);
  assert.equal(lowerBreakout.breakoutSide, 'below');
});

test('keeps the same range identity when swing candle indices shift', () => {
  const candles = makeRangeCandles(2000, 500);
  const expandedCandles = [
    { time: -1, high: 900, low: 600, close: 750 },
    { time: 0, high: 900, low: 600, close: 750 },
    ...candles,
  ];
  const entered = evaluateRangeState(candles, 2200);
  const refreshed = evaluateRangeState(expandedCandles, 2200, entered.state);

  assert.equal(refreshed.isRanging, true);
  assert.equal(refreshed.state.activeRange.id, entered.state.activeRange.id);
});

test('does not enter a new range when its boundaries are already broken by 400 points', () => {
  const result = evaluateRangeState(makeRangeCandles(2000, 500), 2400);
  assert.equal(result.isRanging, false);
  assert.equal(result.transition, 'already_broken');
});

test('restores active range boundaries from persisted state', () => {
  const filePath = path.join(os.tmpdir(), `range-state-${process.pid}-${Date.now()}.json`);
  const candles = makeRangeCandles(2000, 500);
  const entered = evaluateRangeState(candles, 2200);

  try {
    saveRangeStateStore({ 'BTCUSDT:50m': entered.state }, filePath);
    const persisted = loadRangeStateStore(filePath);
    const restored = evaluateRangeState(candles, 2399, persisted['BTCUSDT:50m']);

    assert.equal(restored.isRanging, true);
    assert.equal(restored.range.high.price, 2000);
    assert.equal(restored.range.low.price, 500);
  } finally {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
});

test('uses separate swing candles to filter a one-hour signal', () => {
  const hourlyCloses = [11, 10, 9, 8, 7, 6, 6, 6, 6, 6, 30];
  const signalCandles = hourlyCloses.map((close, index) => ({
    time: index + 1,
    high: close + 1,
    low: close - 1,
    close,
  }));
  const rangingSwingCandles = makeRangeCandles(2110, 500, 2115, 502);
  const trendingSwingCandles = makeRangeCandles(2500, 500, 3401, 500);

  assert.equal(getSignal(signalCandles, rangingSwingCandles), null);
  const rangingAnalysis = getSignalAnalysis(signalCandles, rangingSwingCandles);
  assert.equal(rangingAnalysis.candidateSignal, 'BUY');
  assert.equal(rangingAnalysis.signal, null);
  assert.equal(getSignal(signalCandles, trendingSwingCandles), 'BUY');

  const analysis = getSignalAnalysis(signalCandles, trendingSwingCandles);
  assert.equal(analysis.signal, 'BUY');
  assert.equal(analysis.candidateSignal, 'BUY');
  assert.equal(analysis.signalCandleTime, 11);
  assert.ok(analysis.spread > 0);
  assert.ok(analysis.spreadPercent > 0);
});

test('aggregates only complete 50-minute candles from 5-minute data', () => {
  const fiveMinutes = 5 * 60 * 1000;
  const fiftyMinutes = 50 * 60 * 1000;
  const input = Array.from({ length: 20 }, (_, index) => {
    const time = index * fiveMinutes;
    return {
      time,
      open: 100 + index,
      high: 101 + index,
      low: 99 + index,
      close: 100.5 + index,
      volume: 2,
    };
  });

  const candles = aggregateFiveMinuteCandles(input, fiftyMinutes * 2);

  assert.deepEqual(candles, [
    {
      time: 0,
      open: 100,
      high: 110,
      low: 99,
      close: 109.5,
      volume: 20,
    },
    {
      time: fiftyMinutes,
      open: 110,
      high: 120,
      low: 109,
      close: 119.5,
      volume: 20,
    },
  ]);
  assert.deepEqual(
    aggregateFiveMinuteCandles(input.slice(0, 19), fiftyMinutes * 2).map((candle) => candle.time),
    [0]
  );
});

test('reports SMA separation while waiting for a fresh crossover', () => {
  const risingCandles = Array.from({ length: 20 }, (_, index) => {
    const close = index + 10;
    return { time: index + 1, high: close + 1, low: close - 1, close };
  });
  const trendingSwingCandles = makeRangeCandles(2500, 500, 3401, 500);
  const analysis = getSignalAnalysis(risingCandles, trendingSwingCandles);

  assert.equal(analysis.signal, null);
  assert.equal(analysis.reason, 'Waiting for a fresh 5/10 SMA crossover.');
  assert.ok(analysis.spread > 0);
});

test('scores proximity from the current SMA gap relative to recent gaps and reports the next crossover side', () => {
  const approachingSell = calculateTradeProximity([1, 3, 5, 2]);
  const movingAway = calculateTradeProximity([1, 3, 4, 5]);
  const freshBuySignal = calculateTradeProximity([-2, 1], 'BUY');

  assert.equal(approachingSell.score, 60);
  assert.equal(approachingSell.side, 'SELL');
  assert.equal(approachingSell.gapTrend, 'narrowing');
  assert.equal(movingAway.score, 0);
  assert.equal(movingAway.gapTrend, 'widening');
  assert.equal(freshBuySignal.score, 100);
  assert.equal(freshBuySignal.side, 'BUY');
});

test('counts distinct blocked crossover events and summarizes blocker reasons per pair and timeframe', () => {
  const events = [
    { eventId: 'BTCUSDT:1h:BUY:100', reason: 'market_gate', symbol: 'BTCUSDT', interval: '1h' },
    { eventId: 'BTCUSDT:1h:BUY:100', reason: 'cooldown', symbol: 'BTCUSDT', interval: '1h' },
    { eventId: 'BTCUSDT:1h:BUY:100', reason: 'market_gate', symbol: 'BTCUSDT', interval: '1h' },
    { eventId: 'BTCUSDT:1h:SELL:200', reason: 'ranging_market', symbol: 'BTCUSDT', interval: '1h' },
    { eventId: 'ETHUSDT:1h:BUY:300', reason: 'market_gate', symbol: 'ETHUSDT', interval: '1h' },
  ];

  assert.deepEqual(summarizeBlockedTrades(events, 'BTCUSDT', '1h'), {
    total: 2,
    byReason: { market_gate: 1, cooldown: 1, ranging_market: 1 },
  });
});

test('disables trading on weekends and holiday lockout dates', () => {
  assert.equal(getTradingLockoutReason(new Date(2026, 11, 25)), 'Christmas Day');
  assert.equal(getTradingLockoutReason(new Date(2027, 0, 1)), 'New Year’s Day');
  assert.equal(getTradingLockoutReason(new Date(2026, 3, 3)), 'Good Friday');
  assert.equal(getTradingLockoutReason(new Date(2026, 3, 5)), 'Easter Sunday');
  assert.equal(getTradingLockoutReason(new Date(2026, 10, 28)), 'Saturday');
  assert.equal(getTradingLockoutReason(new Date(2026, 10, 29)), 'Sunday');
  assert.equal(getTradingLockoutReason(new Date(2026, 10, 27)), null);
});

function createMarketCandles(
  currentDayStart,
  highOutcomeDays = 6,
  lowOutcomeDays = 4,
  includeCurrentNextWindow = false,
  includeNeutralBoundaryDay = false
) {
  const candles = [];
  const addCandle = (time, high, low = 100) => {
    candles.push({ time, high, low, close: 100 });
  };

  for (let dayOffset = 1; dayOffset <= 90; dayOffset += 1) {
    const dayStart = currentDayStart - dayOffset * 24 * 60 * 60 * 1000;
    const firstRange = dayOffset <= highOutcomeDays
      ? 3.0
      : dayOffset <= highOutcomeDays + lowOutcomeDays
        ? 2.8
        : includeNeutralBoundaryDay && dayOffset === highOutcomeDays + lowOutcomeDays + 1
          ? 2.9
          : 7.5 + dayOffset / 100;
    for (let hour = 0; hour < 24; hour += 1) {
      let high = 100;
      if (hour === 4) high = 100 + firstRange;
      if (hour === 8) {
        if (dayOffset <= highOutcomeDays) high = 103.0;
        else if (dayOffset <= highOutcomeDays + lowOutcomeDays) high = 102.8;
        else if (includeNeutralBoundaryDay && dayOffset === highOutcomeDays + lowOutcomeDays + 1) high = 102.9;
        else high = 102.95;
      }
      addCandle(dayStart + hour * 60 * 60 * 1000, high);
    }
  }

  for (let hour = 0; hour < 5; hour += 1) {
    addCandle(currentDayStart + hour * 60 * 60 * 1000, hour === 4 ? 103 : 100);
  }
  if (includeCurrentNextWindow) {
    for (let hour = 5; hour < 10; hour += 1) {
      addCandle(currentDayStart + hour * 60 * 60 * 1000, hour === 8 ? 101.5 : 100);
    }
  }

  return candles;
}

test('anchors daily trading windows to WAT midnight', () => {
  const firstWatMidnight = Date.UTC(2026, 11, 12, 23);
  assert.equal(getWatWindowStart(firstWatMidnight + 2 * 60 * 60 * 1000), firstWatMidnight);
  assert.equal(getWatWindowStart(firstWatMidnight + 5 * 60 * 60 * 1000), firstWatMidnight + 5 * 60 * 60 * 1000);
  assert.equal(getWatWindowStart(firstWatMidnight + 20 * 60 * 60 * 1000), firstWatMidnight + 20 * 60 * 60 * 1000);
  assert.equal(getWatWindowStart(firstWatMidnight + 24 * 60 * 60 * 1000), firstWatMidnight + 24 * 60 * 60 * 1000);
});

test('calculates WAT window high-low range and requires every hourly candle', () => {
  const windowStart = Date.UTC(2026, 11, 12, 23);
  const candles = Array.from({ length: 5 }, (_, hour) => ({
    time: windowStart + hour * 60 * 60 * 1000,
    high: 103,
    low: 99,
    close: 100,
  }));

  assert.equal(getFiveHourRange(candles, windowStart, windowStart + 5 * 60 * 60 * 1000), 4);
  assert.equal(getFiveHourRange(candles, windowStart, windowStart + 4 * 60 * 60 * 1000), null);
});

test('counts thresholds using cumulative ranges from midnight through the checkpoint', () => {
  const currentDayStart = Date.UTC(2026, 11, 12, 23);
  const candles = createMarketCandles(currentDayStart);

  const result = evaluateFiveHourMarket(candles, currentDayStart, currentDayStart + 5 * 60 * 60 * 1000);
  assert.equal(result.ready, true);
  assert.ok(Math.abs(result.currentCumulativeRange - 3) < 1e-10);
  assert.ok(Math.abs(result.currentFirstWindowRange - 3) < 1e-10);
  assert.equal(result.highRangeDays, 6);
  assert.equal(result.lowRangeDays, 4);
  assert.equal(result.comparableDays, 10);
  assert.equal(result.allowTrading, true);
});

test('rechecks cumulative market ranges through the current partial hour', () => {
  const currentDayStart = Date.UTC(2026, 11, 12, 23);
  const now = currentDayStart + 5.5 * 60 * 60 * 1000;
  const candles = createMarketCandles(currentDayStart, 6, 4, true);

  const result = evaluateMarketGateAtTime(candles, now);
  assert.equal(result.ready, true);
  assert.equal(result.comparisonHours, 5.5);
  assert.ok(Math.abs(result.currentCumulativeRange - 3) < 1e-10);
  assert.equal(result.highRangeDays, 6);
  assert.equal(result.lowRangeDays, 4);
  assert.equal(result.allowTrading, true);
  assert.equal(result.asOf, new Date(now).toISOString());
});

test('does not report a current-time recheck when the active-hour candle is missing', () => {
  const currentDayStart = Date.UTC(2026, 11, 12, 23);
  const now = currentDayStart + 5.5 * 60 * 60 * 1000;
  const candles = createMarketCandles(currentDayStart, 6, 4, true)
    .filter((candle) => candle.time !== currentDayStart + 5 * 60 * 60 * 1000);

  const result = evaluateMarketGateAtTime(candles, now);
  assert.equal(result.ready, false);
});

test('does not count a historical range exactly at the 2.9% cutoff', () => {
  const currentDayStart = Date.UTC(2026, 11, 12, 23);
  const candles = createMarketCandles(currentDayStart, 5, 4, false, true);

  const result = evaluateFiveHourMarket(candles, currentDayStart, currentDayStart + 5 * 60 * 60 * 1000);
  assert.equal(result.ready, true);
  assert.equal(result.highRangeDays, 5);
  assert.equal(result.lowRangeDays, 4);
  assert.equal(result.comparableDays, 10);
  assert.equal(result.allowTrading, true);
});

test('uses cumulative ranges through the current checkpoint for later windows', () => {
  const currentDayStart = Date.UTC(2026, 11, 12, 23);
  const candles = createMarketCandles(currentDayStart, 6, 4, true);
  const currentSecondWindowCandle = candles.find((candle) => candle.time === currentDayStart + 8 * 60 * 60 * 1000);
  currentSecondWindowCandle.high = 104;

  const result = evaluateFiveHourMarket(
    candles,
    currentDayStart + 5 * 60 * 60 * 1000,
    currentDayStart + 10 * 60 * 60 * 1000
  );
  assert.equal(result.ready, true);
  assert.ok(Math.abs(result.currentCumulativeRange - 4) < 1e-10);
  assert.equal(result.highRangeDays, 6);
  assert.equal(result.lowRangeDays, 4);
  assert.equal(result.allowTrading, true);
});

test('compares cumulative WAT ranges at each checkpoint through the end of the day', () => {
  const currentDayStart = Date.UTC(2026, 11, 12, 23);
  const candles = createMarketCandles(currentDayStart, 6, 4, true);
  const highsByHour = { 8: 105, 13: 106, 18: 107, 22: 108 };
  candles.find((candle) => candle.time === currentDayStart + 8 * 60 * 60 * 1000).high = highsByHour[8];

  for (let hour = 10; hour < 24; hour += 1) {
    candles.push({
      time: currentDayStart + hour * 60 * 60 * 1000,
      high: highsByHour[hour] || 100,
      low: 100,
      close: 100,
    });
  }

  const checkpoints = [
    { startHour: 0, endHour: 5, expectedRange: 3 },
    { startHour: 5, endHour: 10, expectedRange: 5 },
    { startHour: 10, endHour: 15, expectedRange: 6 },
    { startHour: 15, endHour: 20, expectedRange: 7 },
    { startHour: 20, endHour: 24, expectedRange: 8 },
  ];

  for (const checkpoint of checkpoints) {
    const result = evaluateFiveHourMarket(
      candles,
      currentDayStart + checkpoint.startHour * 60 * 60 * 1000,
      currentDayStart + checkpoint.endHour * 60 * 60 * 1000
    );
    assert.equal(result.ready, true);
    assert.equal(result.comparisonHours, checkpoint.endHour);
    assert.ok(
      Math.abs(result.currentCumulativeRange - checkpoint.expectedRange) < 1e-10,
      `00:00-${checkpoint.endHour}:00 expected ${checkpoint.expectedRange}, got ${result.currentCumulativeRange}`
    );
  }
});

test('keeps the next window locked when the similar-day high and low counts tie', () => {
  const currentDayStart = Date.UTC(2026, 11, 12, 23);
  const candles = createMarketCandles(currentDayStart, 5, 5);

  const result = evaluateFiveHourMarket(candles, currentDayStart, currentDayStart + 5 * 60 * 60 * 1000);
  assert.equal(result.highRangeDays, 5);
  assert.equal(result.lowRangeDays, 5);
  assert.equal(result.allowTrading, false);
});

test('does not open the next window when 90 historical cumulative ranges are unavailable', () => {
  const currentDayStart = Date.UTC(2026, 11, 12, 23);
  const candles = Array.from({ length: 5 }, (_, hour) => ({
    time: currentDayStart + hour * 60 * 60 * 1000,
    high: hour === 4 ? 104 : 100,
    low: 100,
    close: 100,
  }));

  const result = evaluateFiveHourMarket(candles, currentDayStart, currentDayStart + 5 * 60 * 60 * 1000);
  assert.equal(result.ready, false);
  assert.match(result.reason, /0 of the required 90 complete historical days/);
});

test('keeps lot size constant regardless of successful trail activations and respects configured size', () => {
  const original = getScaledPositionQty();

  assert.equal(getScaledPositionQty(0), 0.005);
  assert.equal(getScaledPositionQty(2), 0.005);
  assert.equal(getScaledPositionQty(3), 0.005);
  assert.equal(getScaledPositionQty(100), 0.005);

  const { setTradingQty } = require('../autotrader');
  setTradingQty(0.02);
  assert.equal(getScaledPositionQty(0), 0.02);
  assert.equal(getScaledPositionQty(10), 0.02);

  setTradingQty(original);
});

test('builds a valid Bybit close-all market order for linear contracts', () => {
  const order = buildClosePositionOrder('BTCUSDT', 'Sell', 0.002);

  assert.equal(order.category, 'linear');
  assert.equal(order.side, 'Sell');
  assert.equal(order.orderType, 'Market');
  assert.equal(order.qty, '0.002');
  assert.equal(order.reduceOnly, true);
  assert.equal(order.positionIdx, 0);
  assert.equal(order.orderFilter, 'Order');
});
