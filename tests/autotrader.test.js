const test = require('node:test');
const assert = require('node:assert/strict');
const { setLeverageIfPossible, buildExitOrderParams, buildSlTpOrders, extractPositionForSymbol, parsePositionEntryPrice, parsePositionQty, getNextTrailingStopPrice, getScaledPositionQty, getTradingLockoutReason, isRangingMarket, getSignal } = require('../autotrader');
const { buildClosePositionOrder } = require('../closeAllTrades');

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

test('blocks entries when neither the current swing high nor swing low breaks the previous swing', () => {
  const rangingCandles = [
    { time: 1, high: 100, low: 96, close: 98 },
    { time: 2, high: 110, low: 95, close: 108 },
    { time: 3, high: 105, low: 90, close: 92 },
    { time: 4, high: 108, low: 94, close: 106 },
    { time: 5, high: 104, low: 92, close: 102 },
    { time: 6, high: 106, low: 94, close: 105 },
    { time: 7, high: 102, low: 93, close: 101 },
  ];

  assert.equal(isRangingMarket(rangingCandles), true);
  assert.equal(getSignal(rangingCandles), null);
});

test('allows trend classification when a swing breaks outside the previous swing', () => {
  const trendingCandles = [
    { time: 1, high: 100, low: 96, close: 98 },
    { time: 2, high: 110, low: 95, close: 108 },
    { time: 3, high: 105, low: 90, close: 92 },
    { time: 4, high: 108, low: 94, close: 106 },
    { time: 5, high: 112, low: 88, close: 110 },
    { time: 6, high: 115, low: 91, close: 114 },
  ];

  assert.equal(isRangingMarket(trendingCandles), false);
});

test('uses separate swing candles to filter a one-hour signal', () => {
  const hourlyCloses = [11, 10, 9, 8, 7, 6, 6, 6, 6, 6, 30];
  const signalCandles = hourlyCloses.map((close, index) => ({
    time: index + 1,
    high: close + 1,
    low: close - 1,
    close,
  }));
  const rangingSwingCandles = [
    { time: 1, high: 100, low: 96, close: 98 },
    { time: 2, high: 110, low: 95, close: 108 },
    { time: 3, high: 105, low: 90, close: 92 },
    { time: 4, high: 108, low: 94, close: 106 },
    { time: 5, high: 104, low: 92, close: 102 },
    { time: 6, high: 106, low: 94, close: 105 },
    { time: 7, high: 102, low: 93, close: 101 },
  ];
  const trendingSwingCandles = [
    { time: 1, high: 100, low: 96, close: 98 },
    { time: 2, high: 110, low: 95, close: 108 },
    { time: 3, high: 105, low: 90, close: 92 },
    { time: 4, high: 108, low: 94, close: 106 },
    { time: 5, high: 112, low: 88, close: 110 },
    { time: 6, high: 115, low: 91, close: 114 },
  ];

  assert.equal(getSignal(signalCandles, rangingSwingCandles), null);
  assert.equal(getSignal(signalCandles, trendingSwingCandles), 'BUY');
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
