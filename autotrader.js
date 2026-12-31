// === autotrader.js ===
require("dotenv").config();
const axios = require("axios");
const crypto = require("crypto");
const dns = require('dns');
const https = require('https');
const path = require('path');
const { SMA } = require("technicalindicators");
const chalk = require("chalk");
const fs = require("fs");
const { aggregateFiveMinuteCandles } = require('./candleUtils');
const {
  buildExitOrderParams: buildSLTPExitOrderParams,
  buildSlTpOrders: buildSLTPOrderSet,
} = require('./sltp');

const API_KEY = process.env.API_KEY;
const API_SECRET = process.env.API_SECRET;
const BYBIT_BASE_URL = process.env.BYBIT_BASE_URL || 'https://api.bybit.com';
const SYMBOL = "BTCUSDT";
const INTERVAL = "50m";
const DEFAULT_QUANTITY = 0.005;
let configuredQty = DEFAULT_QUANTITY;
const LEVERAGE = 50;
const TP_PERCENT = 0.03;
const SL_PERCENT = 0.015;
const TRAILING_TRIGGER_RATIO = 0.3;
const TRAILING_STOP_POINTS_ACTIVE = 200;
const TRAILING_STOP_POINTS_REMAINING = 100;
const TRAILING_POINT_SIZE = 1;
const MIN_TRAILING_UPDATE_POINTS = 100;
const INITIAL_TP_POINTS = 1000;
const INITIAL_SL_POINTS = 500;
const MARKET_WINDOW_HOURS = 5;
const MARKET_HISTORY_DAYS = 90;
const HIGH_RANGE_THRESHOLD_PERCENT = 2.9;
const LOW_RANGE_THRESHOLD_PERCENT = 2.9;
const ONE_HOUR_MS = 60 * 60 * 1000;
const WAT_DAY_MS = 24 * ONE_HOUR_MS;
const SIMILAR_MARKET_DAYS = 10;
const WAT_OFFSET_MS = ONE_HOUR_MS;
const MARKET_GATE_RETRY_MS = 15 * 60 * 1000;
const MAX_SWING_PAIR_DISTANCE_POINTS = 800;
const MIN_SWING_RANGE_POINTS = 1200;
const RANGE_BREAKOUT_POINTS = 400;
const RANGE_STATE_FILE = path.join(__dirname, 'range-state.json');

function getDistanceBasedLevels(side, entryPrice) {
  const tpDistance = INITIAL_TP_POINTS;
  const slDistance = INITIAL_SL_POINTS;

  if (side === "BUY") {
    return {
      tp: Number((entryPrice + tpDistance).toFixed(PRICE_PRECISION)),
      sl: Number((entryPrice - slDistance).toFixed(PRICE_PRECISION)),
    };
  }

  return {
    tp: Number((entryPrice - tpDistance).toFixed(PRICE_PRECISION)),
    sl: Number((entryPrice + slDistance).toFixed(PRICE_PRECISION)),
  };
}

const INTERVAL_MS = {
  "1m": 60 * 1000,
  "5m": 5 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "30m": 30 * 60 * 1000,
  "50m": 50 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
};
const CONFIRMATION_WAIT = 2 * 60 * 1000;
const PRICE_PRECISION = 2;
const QTY_PRECISION = 3;
const RECV_WINDOW = 5000;
const LOG_FILE = 'trading-log.txt';

// === LOGGING ===
function appendTradeLog(message) {
  const entry = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.appendFileSync(LOG_FILE, entry);
    console.log(entry.trim());
    return true;
  } catch (err) {
    console.warn(chalk.yellow(`⚠️ Unable to append to ${LOG_FILE}: ${err.message}`));
    return false;
  }
}

const BLOCKED_TRADE_LOG_MARKER = '[BLOCKED TRADE] ';
let blockedTradeEventsCache = null;

function getBlockedTradeEvents() {
  if (blockedTradeEventsCache) return blockedTradeEventsCache;
  blockedTradeEventsCache = [];
  if (!fs.existsSync(LOG_FILE)) return blockedTradeEventsCache;

  const log = fs.readFileSync(LOG_FILE, 'utf8');
  for (const line of log.split(/\r?\n/)) {
    const markerIndex = line.indexOf(BLOCKED_TRADE_LOG_MARKER);
    if (markerIndex === -1) continue;
    try {
      const event = JSON.parse(line.slice(markerIndex + BLOCKED_TRADE_LOG_MARKER.length));
      if (event && event.eventId && event.reason && event.symbol && event.interval) {
        blockedTradeEventsCache.push(event);
      }
    } catch (error) {
      console.warn(`⚠️ Unable to parse blocked-trade log entry: ${error.message}`);
    }
  }
  return blockedTradeEventsCache;
}

function recordBlockedTrade(reason, analysis, symbol = currentSymbol, interval = currentInterval) {
  if (!analysis.candidateSignal || !Number.isFinite(analysis.signalCandleTime)) return;
  const eventId = `${symbol}:${interval}:${analysis.candidateSignal}:${analysis.signalCandleTime}`;
  const events = getBlockedTradeEvents();
  if (events.some((event) => event.eventId === eventId && event.reason === reason)) return;

  const event = {
    eventId,
    reason,
    symbol,
    interval,
    side: analysis.candidateSignal,
    candleTime: analysis.signalCandleTime,
  };
  if (appendTradeLog(`⛔ ${BLOCKED_TRADE_LOG_MARKER}${JSON.stringify(event)}`)) {
    events.push(event);
  }
}

function summarizeBlockedTrades(events, symbol, interval) {
  const matchingEventsByKey = new Map();
  for (const event of events) {
    if (event.symbol !== symbol || event.interval !== interval) continue;
    matchingEventsByKey.set(`${event.eventId}:${event.reason}`, event);
  }
  const matchingEvents = Array.from(matchingEventsByKey.values());
  const distinctTrades = new Set(matchingEvents.map((event) => event.eventId));
  const byReason = {};
  for (const event of matchingEvents) {
    byReason[event.reason] = (byReason[event.reason] || 0) + 1;
  }
  return {
    total: distinctTrades.size,
    byReason,
  };
}

function getBlockedTradeSummary(symbol, interval) {
  return summarizeBlockedTrades(getBlockedTradeEvents(), symbol, interval);
}

let timeOffset = 0;
let watcherInterval = null;
let currentSymbol = SYMBOL;
let currentInterval = INTERVAL;

let currentPosition = null;
let lastPositionClosedAt = 0;
let lastTradeTime = 0;
let lastConfig = null;
let isOpeningPosition = false; // Prevent concurrent position opens
let successfulTrailActivations = 0;
let lastMarketGateWindowStart = null;
let lastMarketGateAttemptAt = 0;
let marketGateDecision = null;

function getEasterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

function getTradingLockoutReason(date = new Date()) {
  const month = date.getMonth() + 1;
  const dateOfMonth = date.getDate();
  if (month === 12 && dateOfMonth === 25) return 'Christmas Day';
  if (month === 1 && dateOfMonth === 1) return 'New Year’s Day';

  const easterSunday = getEasterSunday(date.getFullYear());
  const goodFriday = new Date(easterSunday);
  goodFriday.setDate(easterSunday.getDate() - 2);

  if (
    date.getFullYear() === easterSunday.getFullYear() &&
    date.getMonth() === easterSunday.getMonth() &&
    date.getDate() === easterSunday.getDate()
  ) return 'Easter Sunday';

  if (
    date.getFullYear() === goodFriday.getFullYear() &&
    date.getMonth() === goodFriday.getMonth() &&
    date.getDate() === goodFriday.getDate()
  ) return 'Good Friday';

  const day = date.getDay();
  if (day === 0) return 'Sunday';
  if (day === 6) return 'Saturday';

  return null;
}

function setTradingQty(newQty) {
  const parsedQty = Number(newQty);
  if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
    throw new Error('Trading quantity must be a positive number');
  }
  configuredQty = Number(parsedQty.toFixed(3));
  return configuredQty;
}

function getScaledPositionQty(successfulActivations = successfulTrailActivations) {
  return configuredQty;
}

function formatQty(q) {
  const factor = 10 ** QTY_PRECISION;
  return Math.max(0, Math.floor(q * factor) / factor);
}

function formatPrice(p) {
  return parseFloat(p.toFixed(PRICE_PRECISION));
}

function buildExitOrderParams(side, triggerPrice, qty, kind) {
  const params = buildSLTPExitOrderParams({
    side,
    symbol: currentSymbol,
    triggerPrice,
    qty,
    kind,
    category: "linear",
  });

  params.orderFilter = "Order";
  params.positionIdx = 0;
  return params;
}

function buildSlTpOrders({ side, entryPrice, qty, tpPercent = TP_PERCENT, slPercent = SL_PERCENT }) {
  const orderSet = buildSLTPOrderSet({
    side,
    entryPrice,
    qty,
    tpPercent,
    slPercent,
    symbol: currentSymbol,
  });

  if (orderSet?.tpOrder) {
    orderSet.tpOrder.orderFilter = "Order";
    orderSet.tpOrder.positionIdx = 0;
  }

  if (orderSet?.slOrder) {
    orderSet.slOrder.orderFilter = "Order";
    orderSet.slOrder.positionIdx = 0;
  }

  return orderSet;
}

function getServerTime() {
  return Date.now() + timeOffset;
}

function toBybitSide(side) {
  return side === "BUY" ? "Buy" : "Sell";
}

function buildQuery(params) {
  return Object.entries(params)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, val]) => `${key}=${encodeURIComponent(val)}`)
    .join("&");
}

function extractTickerFromResponse(data) {
  const result = data?.result;
  if (!result) return null;
  if (Array.isArray(result)) return result[0] || null;
  if (Array.isArray(result.list)) return result.list[0] || null;
  return result;
}

function extractPositionForSymbol(positionInfo, symbol = SYMBOL) {
  if (Array.isArray(positionInfo)) {
    return positionInfo.find((p) => p.symbol === symbol) || positionInfo[0] || null;
  }

  if (Array.isArray(positionInfo?.list)) {
    return positionInfo.list.find((p) => p.symbol === symbol) || positionInfo.list[0] || null;
  }

  if (positionInfo?.symbol === symbol) {
    return positionInfo;
  }

  return positionInfo || null;
}

function parsePositionEntryPrice(position) {
  if (!position) return 0;
  const entryPrice = position.entryPrice ?? position.entry_price ?? position.avgPrice ?? position.avg_price ?? 0;
  return Number(entryPrice) || 0;
}

function parsePositionQty(position) {
  if (!position) return 0;
  const qty = position.size ?? position.pos_qty ?? position.positionSize ?? position.position_size ?? 0;
  return Math.abs(Number(qty) || 0);
}

function parseTickerPrice(ticker) {
  if (!ticker) return 0;
  const price = ticker.lastPrice ?? ticker.last_price ?? ticker.last_price_e4 ?? ticker.last_price_e5 ?? ticker.mark_price ?? ticker.price ?? ticker.close;
  return parseFloat(price) || 0;
}

function signParams(params, timestamp = null) {
  const query = buildQuery(params);
  const signStr = timestamp ? `${timestamp}${API_KEY}${RECV_WINDOW}${query}` : query;
  return crypto.createHmac("sha256", API_SECRET).update(signStr).digest("hex");
}

function signPostRequest(timestamp, jsonBody) {
  const signStr = `${timestamp}${API_KEY}${RECV_WINDOW}${jsonBody}`;
  return crypto.createHmac("sha256", API_SECRET).update(signStr).digest("hex");
}

async function getLatestPrice(symbol = SYMBOL) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const resp = await axios.get(`${BYBIT_BASE_URL}/v5/market/tickers`, { params: { symbol, category: 'linear' }, timeout: 15000 });
      const ticker = extractTickerFromResponse(resp.data);
      const price = parseTickerPrice(ticker);
      if (price > 0) return price;

      console.warn(chalk.yellow(`⚠️ Could not parse market price from ticker response for ${symbol}. Response: ${JSON.stringify(resp.data)}`));
      if (attempt < 3) {
        await sleep(500 * Math.pow(2, attempt - 1));
        continue;
      }
      return 0;
    } catch (err) {
      const isNetworkErr = err.code === 'ENOTFOUND' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'EAI_AGAIN';
      if (isNetworkErr && attempt < 3) {
        await sleep(500 * Math.pow(2, attempt - 1));
        continue;
      }
      throw err;
    }
  }
  return 0;
}

async function getWalletBalance() {
  const data = await bybitRequest('GET', '/v5/account/wallet-balance', {
    coin: 'USDT',
    accountType: 'UNIFIED',
  });

  const account = data.list?.find((acc) => acc.accountType === 'UNIFIED') || data.list?.[0] || data;
  const usdt = account?.coin?.find((c) => c.coin === 'USDT') || account;
  return parseFloat(usdt?.available_balance ?? usdt?.walletBalance ?? usdt?.equity ?? 0) || 0;
}

function calculateMaxQty(availableBalance, price) {
  if (!price || price <= 0) return 0;
  const safetyFactor = 0.95;
  const maxQty = (availableBalance * LEVERAGE * safetyFactor) / price;
  const rounded = Math.floor(maxQty * 10 ** QTY_PRECISION) / 10 ** QTY_PRECISION;
  return formatQty(rounded);
}

async function syncServerTime() {
  try {
    const response = await axios.get(`${BYBIT_BASE_URL}/v3/public/time`);
    const serverTime = parseFloat(response.data.result.timeNano) / 1e6;
    timeOffset = Math.round(serverTime - Date.now());
    console.log(chalk.yellow(`⏰ Server time sync: offset = ${timeOffset}ms`));
  } catch (err) {
    console.error(chalk.red("⚠️  Could not sync server time, using local time"));
    timeOffset = 0;
  }
}

async function bybitRequest(method, path, params = {}) {
  const maxAttempts = 3;
  let attempt = 0;
  let lastErr = null;

  while (attempt < maxAttempts) {
    try {
      attempt += 1;
      const timestamp = Math.floor(getServerTime());

      const config = {
        method,
        url: `${BYBIT_BASE_URL}${path}`,
        timeout: 15000,
        headers: {
          "X-BAPI-API-KEY": API_KEY,
          "X-BAPI-TIMESTAMP": timestamp,
          "X-BAPI-RECV-WINDOW": RECV_WINDOW,
        },
      };

      // For POST, send params in body and sign with timestamp+api_key+recv_window+body format
      if (method.toUpperCase() === "POST") {
        config.data = params;
        const jsonBody = JSON.stringify(params);
        config.headers["Content-Type"] = "application/json";
        config.headers["X-BAPI-SIGN"] = signPostRequest(timestamp, jsonBody);
      } else {
        // For GET, use query params with sorted query string signature
        const authParams = {
          api_key: API_KEY,
          timestamp,
          recv_window: RECV_WINDOW,
          ...params,
        };
        const query = buildQuery(authParams);
        config.url += `?${query}`;
        config.headers["X-BAPI-SIGN"] = signParams(authParams, timestamp);
      }

      // debug: show full request URL for troubleshooting
      console.log(chalk.gray(`➡️ Bybit request: ${method.toUpperCase()} ${config.url}`));

      // keep last config for possible fallback
      lastConfig = config;

      const { data } = await axios(config);
      if (data.retCode && data.retCode !== 0) {
        const msg = data.retMsg || JSON.stringify(data);
        console.error(chalk.red(`❌ Bybit API returned error payload: ${JSON.stringify(data)}`));
        throw new Error(msg);
      }
      return data.result ?? data;
    } catch (err) {
      lastErr = err;
      const isNetworkErr = err.code === 'ENOTFOUND' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'EAI_AGAIN';
      if (isNetworkErr && attempt < maxAttempts) {
        const waitMs = 500 * Math.pow(2, attempt - 1);
        console.warn(chalk.yellow(`⚠️ Network error (${err.code}). Retry ${attempt}/${maxAttempts} in ${waitMs}ms...`));
        await sleep(waitMs);
        continue;
      }

      // last resort: try alternate DNS resolution and request by IP
      if (isNetworkErr && lastConfig) {
        try {
          console.warn(chalk.yellow('⚠️ Attempting alternate DNS resolution (8.8.8.8/1.1.1.1) and request by IP'));
          const altResp = await requestViaAlternateDns(lastConfig.url, lastConfig);
          const altData = altResp.data;
          if (altData.retCode && altData.retCode !== 0) {
            throw new Error(altData.retMsg || JSON.stringify(altData));
          }
          return altData.result ?? altData;
        } catch (altErr) {
          console.error(chalk.red('❌ Alternate DNS request failed:'), altErr.message || altErr);
        }
      }

      // try to surface full response when available
      if (err.response) {
        console.error(chalk.red(`❌ Bybit HTTP ${err.response.status} ${err.response.statusText}`));
        console.error(chalk.red('Response data:'), err.response.data);
        if (err.response.status === 404) {
          console.error(chalk.red('⚠️ 404 Not Found - check the endpoint path and API version for this request.'));
        }
      } else {
        console.error(chalk.red('❌ Bybit API error:'), err.message);
        if (err.code === 'ENOTFOUND') {
          console.error(chalk.red('⚠️ DNS lookup failed for BYBIT host. Check network, DNS, or BYBIT_BASE_URL in .env'));
        }
      }

      throw err;
    }
  }

  // if we fallthrough, rethrow the last error
  throw lastErr;
}

function mapIntervalToBybit(interval) {
  const map = {
    "1m": "1",
    "5m": "5",
    "15m": "15",
    "30m": "30",
    "1h": "60",
    "4h": "240",
    "1d": "D",
  };
  return map[interval] || interval;
}

async function getCandles(interval = currentInterval, symbol = currentSymbol) {
  const isFiftyMinuteInterval = interval === '50m';
  const intervalValue = isFiftyMinuteInterval ? '5' : mapIntervalToBybit(interval);
  const limit = isFiftyMinuteInterval ? 1000 : 100;
  // public market data: retry transient network errors
  let data;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const resp = await axios.get(`${BYBIT_BASE_URL}/v5/market/kline`, {
        params: { symbol, interval: intervalValue, limit },
        timeout: 15000,
      });
      data = resp.data;
      break;
    } catch (err) {
      const isNetworkErr = err.code === 'ENOTFOUND' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'EAI_AGAIN';
      if (isNetworkErr && attempt < 3) {
        const wait = 500 * Math.pow(2, attempt - 1);
        console.warn(chalk.yellow(`⚠️ Network error fetching candles (${err.code}), retry ${attempt}/3 in ${wait}ms`));
        // eslint-disable-next-line no-await-in-loop
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
  const candles = (data.result?.list || []).map((c) => ({
    time: parseInt(c[0], 10),
    open: parseFloat(c[1]),
    high: parseFloat(c[2]),
    low: parseFloat(c[3]),
    close: parseFloat(c[4]),
  }));

  return isFiftyMinuteInterval ? aggregateFiveMinuteCandles(candles) : candles;
}

function getWatWindowStart(timestamp) {
  const dayStart = getWatDayStart(timestamp);
  const hourOfDay = Math.floor((timestamp - dayStart) / ONE_HOUR_MS);
  return dayStart + Math.floor(hourOfDay / MARKET_WINDOW_HOURS) * MARKET_WINDOW_HOURS * ONE_HOUR_MS;
}

function getWatDayStart(timestamp) {
  const date = new Date(timestamp + WAT_OFFSET_MS);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - WAT_OFFSET_MS;
}

function getWindowEnd(windowStart) {
  const dayStart = getWatDayStart(windowStart);
  return Math.min(windowStart + MARKET_WINDOW_HOURS * ONE_HOUR_MS, dayStart + WAT_DAY_MS);
}

function getPriceRangePercent(candles, windowStart, windowEnd, now = Date.now(), includeCurrentCandle = false) {
  if (now < windowEnd) return null;

  const windowCandles = new Map();
  for (const candle of candles) {
    const time = Number(candle.time);
    if (!Number.isFinite(time) || time < windowStart || time >= windowEnd
      || (!includeCurrentCandle && time + ONE_HOUR_MS > now)) continue;
    const hour = Math.floor((time - windowStart) / ONE_HOUR_MS);
    windowCandles.set(hour, candle);
  }
  const expectedHours = (windowEnd - windowStart) / ONE_HOUR_MS;
  const requiredCandles = includeCurrentCandle ? Math.ceil(expectedHours) : expectedHours;
  if (windowCandles.size !== requiredCandles) return null;

  const observed = Array.from(windowCandles.values());
  const high = Math.max(...observed.map((candle) => Number(candle.high)));
  const low = Math.min(...observed.map((candle) => Number(candle.low)));
  const averageClose = observed.reduce((sum, candle) => sum + Number(candle.close), 0) / observed.length;
  if (![high, low, averageClose].every(Number.isFinite) || low <= 0 || averageClose <= 0) return null;

  return ((high - low) / averageClose) * 100;
}

function getFiveHourRange(candles, windowStart, now = Date.now()) {
  return getPriceRangePercent(candles, windowStart, getWindowEnd(windowStart), now);
}

function evaluateCumulativeMarketGate(candles, currentDayStart, comparisonEnd, now, includeCurrentCandle = false) {
  const currentCumulativeRange = getPriceRangePercent(
    candles,
    currentDayStart,
    comparisonEnd,
    now,
    includeCurrentCandle
  );
  if (currentCumulativeRange === null) {
    return { ready: false, reason: 'The cumulative WAT market range is not available for this time.' };
  }

  const elapsedDayMs = comparisonEnd - currentDayStart;
  const historicalDays = [];
  for (let dayOffset = 1; dayOffset <= MARKET_HISTORY_DAYS; dayOffset += 1) {
    const historicalDayStart = currentDayStart - dayOffset * WAT_DAY_MS;
    const cumulativeRange = getPriceRangePercent(
      candles,
      historicalDayStart,
      historicalDayStart + elapsedDayMs,
      now,
      includeCurrentCandle
    );
    if (cumulativeRange === null) continue;
    historicalDays.push({
      dayStart: historicalDayStart,
      cumulativeRange,
    });
  }

  if (historicalDays.length !== MARKET_HISTORY_DAYS) {
    return {
      ready: false,
      reason: `Only ${historicalDays.length} of the required ${MARKET_HISTORY_DAYS} complete historical days are available.`,
    };
  }

  const similarDays = historicalDays
    .sort((a, b) => Math.abs(a.cumulativeRange - currentCumulativeRange) - Math.abs(b.cumulativeRange - currentCumulativeRange))
    .slice(0, SIMILAR_MARKET_DAYS);

  let highRangeDays = 0;
  let lowRangeDays = 0;
  for (const similarDay of similarDays) {
    const classifiedRange = Number(similarDay.cumulativeRange.toFixed(8));
    if (classifiedRange > HIGH_RANGE_THRESHOLD_PERCENT) highRangeDays += 1;
    if (classifiedRange < LOW_RANGE_THRESHOLD_PERCENT) lowRangeDays += 1;
  }

  return {
    ready: true,
    currentCumulativeRange,
    comparisonHours: elapsedDayMs / ONE_HOUR_MS,
    highRangeDays,
    lowRangeDays,
    comparableDays: similarDays.length,
    similarDays,
    allowTrading: highRangeDays > lowRangeDays,
  };
}

function evaluateFiveHourMarket(candles, windowStart, now = Date.now()) {
  const currentRangePercent = getFiveHourRange(candles, windowStart, now);
  if (currentRangePercent === null) {
    return { ready: false, reason: 'The completed WAT market window is not available.' };
  }

  const currentDayStart = getWatDayStart(windowStart);
  const result = evaluateCumulativeMarketGate(
    candles,
    currentDayStart,
    getWindowEnd(windowStart),
    now
  );
  if (!result.ready) return result;

  return {
    ...result,
    currentRangePercent,
    currentFirstWindowRange: result.currentCumulativeRange,
  };
}

function evaluateMarketGateAtTime(candles, now = Date.now()) {
  const currentDayStart = getWatDayStart(now);
  const result = evaluateCumulativeMarketGate(candles, currentDayStart, now, now, true);
  if (!result.ready) return result;

  return {
    ...result,
    currentRangePercent: result.currentCumulativeRange,
    currentFirstWindowRange: result.currentCumulativeRange,
    asOf: new Date(now).toISOString(),
  };
}

async function getHourlyCandlesForRange(startTime, endTime, symbol = currentSymbol) {
  const candlesByTime = new Map();
  let pageEnd = endTime;

  while (pageEnd > startTime) {
    const response = await axios.get(`${BYBIT_BASE_URL}/v5/market/kline`, {
      params: {
        category: 'linear',
        symbol,
        interval: '60',
        start: startTime,
        end: pageEnd,
        limit: 1000,
      },
      timeout: 15000,
    });
    if (response.data?.retCode !== 0) {
      throw new Error(response.data?.retMsg || 'Bybit returned an error while fetching hourly market history.');
    }

    const rows = response.data.result?.list || [];
    if (rows.length === 0) break;

    let oldestTime = pageEnd;
    for (const row of rows) {
      const time = Number(row[0]);
      if (time < startTime || time > endTime) continue;
      candlesByTime.set(time, {
        time,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
      });
      oldestTime = Math.min(oldestTime, time);
    }
    if (oldestTime >= pageEnd) break;
    pageEnd = oldestTime - 1;
  }

  return Array.from(candlesByTime.values());
}

async function recheckMarketGateNow(symbol = currentSymbol, now = Date.now()) {
  if (!/^[A-Z0-9]+$/.test(symbol)) {
    throw new Error('Invalid trading symbol for market-gate recheck.');
  }

  const currentDayStart = getWatDayStart(now);
  const historyStart = currentDayStart - MARKET_HISTORY_DAYS * WAT_DAY_MS;
  const candles = await getHourlyCandlesForRange(historyStart, now, symbol);
  const result = evaluateMarketGateAtTime(candles, now);
  if (!result.ready) {
    throw new Error(result.reason);
  }

  const appliedToRunningBot = Boolean(watcherInterval && symbol === currentSymbol);
  if (appliedToRunningBot) {
    const currentWindowStart = getWatWindowStart(now);
    lastMarketGateWindowStart = currentWindowStart === currentDayStart
      ? currentWindowStart - 4 * ONE_HOUR_MS
      : currentWindowStart - MARKET_WINDOW_HOURS * ONE_HOUR_MS;
    marketGateDecision = result.allowTrading;
  }

  appendTradeLog(
    `📊 Manual WAT market gate recheck: ${result.allowTrading ? 'OPEN' : 'LOCKED'} | Symbol=${symbol} | Comparison=00:00-${new Date(now + WAT_OFFSET_MS).toISOString().slice(11, 16)} WAT | Cumulative range=${result.currentCumulativeRange.toFixed(2)}% | nearest ${result.comparableDays} historical ranges: >${HIGH_RANGE_THRESHOLD_PERCENT}%=${result.highRangeDays}, <${LOW_RANGE_THRESHOLD_PERCENT}%=${result.lowRangeDays}${appliedToRunningBot ? ' | Applied to running bot' : ' | Calculation only'}`
  );

  return {
    symbol,
    ...result,
    appliedToRunningBot,
  };
}

async function getTradeReadiness(symbol = currentSymbol, interval = currentInterval, now = Date.now()) {
  if (!/^[A-Z0-9]+$/.test(symbol)) {
    throw new Error('Invalid trading symbol for readiness check.');
  }
  if (!Object.prototype.hasOwnProperty.call(INTERVAL_MS, interval)) {
    throw new Error('Invalid trading interval for readiness check.');
  }
  if (watcherInterval && (symbol !== currentSymbol || interval !== currentInterval)) {
    throw new Error('Readiness checks must use the running bot’s symbol and timeframe.');
  }

  const checkingRunningBot = Boolean(watcherInterval);
  const lockoutReason = getTradingLockoutReason(new Date(now));
  const candles = await getCandles(interval, symbol);
  const rangeState = await refreshRangingMarketState(candles, symbol, interval);
  const signalAnalysis = getSignalAnalysis(candles, candles, rangeState.isRanging);

  let marketGate;
  if (checkingRunningBot) {
    marketGate = await refreshFiveHourMarketGate(now);
  } else {
    const currentWindowStart = getWatWindowStart(now);
    const completedWindowStart = currentWindowStart === getWatDayStart(currentWindowStart)
      ? currentWindowStart - 4 * ONE_HOUR_MS
      : currentWindowStart - MARKET_WINDOW_HOURS * ONE_HOUR_MS;
    const historyDayStart = getWatDayStart(completedWindowStart);
    const gateCandles = await getHourlyCandlesForRange(
      historyDayStart - MARKET_HISTORY_DAYS * WAT_DAY_MS,
      getWindowEnd(completedWindowStart),
      symbol
    );
    const gateResult = evaluateFiveHourMarket(gateCandles, completedWindowStart, now);
    if (!gateResult.ready) {
      throw new Error(gateResult.reason);
    }
    marketGate = { allowed: gateResult.allowTrading };
  }

  const checkingCurrentBotState = symbol === currentSymbol;
  const secondsSinceLastTrade = checkingCurrentBotState && lastTradeTime > 0
    ? Math.max(0, (now - lastTradeTime) / 1000)
    : Number.POSITIVE_INFINITY;
  const cooldownRemainingSeconds = Math.max(0, 1800 - secondsSinceLastTrade);
  const activePosition = checkingCurrentBotState ? currentPosition : null;
  const openingPosition = checkingCurrentBotState && isOpeningPosition;
  const sameSidePositionConflict = Boolean(signalAnalysis.signal && signalAnalysis.signal === activePosition);
  const tradeProximity = calculateTradeProximity(signalAnalysis.spreadHistory, signalAnalysis.signal);
  const blockers = [];

  if (!checkingRunningBot) blockers.push('The bot is stopped; this is a calculation-only check.');
  if (lockoutReason) blockers.push(`Trading is disabled: ${lockoutReason}.`);
  if (!marketGate.allowed) blockers.push('The market gate is locked.');
  if (!signalAnalysis.signal) blockers.push(signalAnalysis.reason);
  if (sameSidePositionConflict) {
    blockers.push(`A ${activePosition} position is already active.`);
  }
  if (cooldownRemainingSeconds > 0) {
    blockers.push(`Trade cooldown: ${Math.ceil(cooldownRemainingSeconds / 60)} minute(s) remain.`);
  }
  if (openingPosition) blockers.push('A position is currently opening.');

  const canBeginConfirmation = blockers.length === 0;
  const summary = canBeginConfirmation
    ? `${signalAnalysis.signal} signal is present. The bot must confirm it remains valid for ${CONFIRMATION_WAIT / 1000} seconds before attempting entry.`
    : 'The bot is not ready to begin entry confirmation.';

  return {
    symbol,
    interval,
    asOf: new Date(now).toISOString(),
    marketGateOpen: marketGate.allowed,
    lockoutReason,
    signal: signalAnalysis.signal,
    nextCrossoverSide: tradeProximity.side,
    gapTrend: tradeProximity.gapTrend,
    signalReason: signalAnalysis.reason,
    crossoversInLookback: signalAnalysis.crossovers,
    rangingMarket: signalAnalysis.ranging,
    rangeHigh: rangeState.isRanging ? rangeState.range.high.price : null,
    rangeLow: rangeState.isRanging ? rangeState.range.low.price : null,
    rangeBreakoutAbove: rangeState.isRanging
      ? rangeState.range.high.price + RANGE_BREAKOUT_POINTS
      : null,
    rangeBreakoutBelow: rangeState.isRanging
      ? rangeState.range.low.price - RANGE_BREAKOUT_POINTS
      : null,
    sma5: signalAnalysis.last5 ?? null,
    sma10: signalAnalysis.last10 ?? null,
    smaGap: Number.isFinite(signalAnalysis.spread) ? Math.abs(signalAnalysis.spread) : null,
    smaGapPercent: Number.isFinite(signalAnalysis.spreadPercent) ? Math.abs(signalAnalysis.spreadPercent) : null,
    sma5AboveSma10: Number.isFinite(signalAnalysis.spread) ? signalAnalysis.spread > 0 : null,
    activePosition,
    cooldownRemainingSeconds,
    openingPosition,
    checkingRunningBot,
    canBeginConfirmation,
    proximityScore: tradeProximity.score,
    normalizedGapPercent: tradeProximity.normalizedGapPercent,
    blockedTradeCount: getBlockedTradeSummary(symbol, interval),
    confirmationSeconds: CONFIRMATION_WAIT / 1000,
    blockers,
    summary,
  };
}

async function refreshFiveHourMarketGate(now = Date.now()) {
  const currentWindowStart = getWatWindowStart(now);
  const completedWindowStart = currentWindowStart === getWatDayStart(currentWindowStart)
    ? currentWindowStart - 4 * ONE_HOUR_MS
    : currentWindowStart - MARKET_WINDOW_HOURS * ONE_HOUR_MS;
  const shouldCheckWindow = lastMarketGateWindowStart !== completedWindowStart;
  const retryReady = now - lastMarketGateAttemptAt >= MARKET_GATE_RETRY_MS;
  if (shouldCheckWindow && retryReady) {
    lastMarketGateAttemptAt = now;
    const historyDayStart = getWatDayStart(completedWindowStart);
    const historyStart = historyDayStart - MARKET_HISTORY_DAYS * WAT_DAY_MS;
    const historyEnd = getWindowEnd(completedWindowStart);
    try {
      const candles = await getHourlyCandlesForRange(historyStart, historyEnd);
      const result = evaluateFiveHourMarket(candles, completedWindowStart, now);
      if (!result.ready) {
        throw new Error(result.reason);
      }
      marketGateDecision = result.allowTrading;
      lastMarketGateWindowStart = completedWindowStart;
      appendTradeLog(
        `📊 WAT market gate for next window: ${result.allowTrading ? 'OPEN' : 'LOCKED'} | Comparison=00:00-${String(result.comparisonHours).padStart(2, '0')}:00 WAT | Current cumulative range=${result.currentCumulativeRange.toFixed(2)}% | nearest ${result.comparableDays} of ${MARKET_HISTORY_DAYS} historical cumulative ranges: >${HIGH_RANGE_THRESHOLD_PERCENT}%=${result.highRangeDays}, <${LOW_RANGE_THRESHOLD_PERCENT}%=${result.lowRangeDays}`
      );
    } catch (error) {
      console.error(chalk.red(`⚠️ Unable to refresh WAT five-hour market gate: ${error.message}`));
      appendTradeLog(`⚠️ Market gate refresh failed; retaining previous decision (${marketGateDecision === null ? 'locked' : marketGateDecision ? 'open' : 'locked'}): ${error.message}`);
    }
  }

  return { allowed: marketGateDecision === true };
}

function countMovingAverageCrossovers(candles, fastPeriod = 5, slowPeriod = 10, lookback = 7) {
  const closes = candles.map((c) => c.close);
  const smaFast = SMA.calculate({ period: fastPeriod, values: closes });
  const smaSlow = SMA.calculate({ period: slowPeriod, values: closes });

  if (smaFast.length < 1 || smaSlow.length < 1) return 0;
  const fastAligned = smaFast.slice(smaFast.length - smaSlow.length);
  if (fastAligned.length !== smaSlow.length) return 0;

  const diff = fastAligned.map((value, idx) => value - smaSlow[idx]);
  if (diff.length < 2) return 0;

  let crossovers = 0;
  const start = Math.max(1, diff.length - lookback);
  for (let i = start; i < diff.length; i += 1) {
    const prev = diff[i - 1];
    const current = diff[i];
    if (prev === 0 || current === 0) continue;
    if ((prev < 0 && current > 0) || (prev > 0 && current < 0)) {
      crossovers += 1;
    }
  }

  return crossovers;
}

function getChronologicalCandles(candles) {
  if (!Array.isArray(candles) || candles.length < 2) return Array.isArray(candles) ? candles : [];
  const hasTimes = candles.every((candle) => Number.isFinite(Number(candle?.time)));
  return hasTimes
    ? [...candles].sort((a, b) => Number(a.time) - Number(b.time))
    : candles;
}

function findSwingPoints(candles, swingPeriod = 1) {
  const ordered = getChronologicalCandles(candles);
  const period = Number.isInteger(swingPeriod) && swingPeriod > 0 ? swingPeriod : 1;
  const swingHighs = [];
  const swingLows = [];

  for (let i = period; i < ordered.length - period; i += 1) {
    const currentHigh = ordered[i]?.high;
    const currentLow = ordered[i]?.low;

    let isSwingHigh = Number.isFinite(currentHigh);
    let isSwingLow = Number.isFinite(currentLow);
    for (let offset = 1; offset <= period; offset += 1) {
      const previousHigh = ordered[i - offset]?.high;
      const nextHigh = ordered[i + offset]?.high;
      const previousLow = ordered[i - offset]?.low;
      const nextLow = ordered[i + offset]?.low;

      if (isSwingHigh && (!Number.isFinite(previousHigh) || !Number.isFinite(nextHigh)
        || currentHigh <= previousHigh || currentHigh <= nextHigh)) {
        isSwingHigh = false;
      }
      if (isSwingLow && (!Number.isFinite(previousLow) || !Number.isFinite(nextLow)
        || currentLow >= previousLow || currentLow >= nextLow)) {
        isSwingLow = false;
      }
    }

    if (isSwingHigh) swingHighs.push({ index: i, price: currentHigh });
    if (isSwingLow) swingLows.push({ index: i, price: currentLow });
  }

  return { swingHighs, swingLows };
}

function getRangeCandidate(candles, swingPeriod = 1) {
  const orderedCandles = getChronologicalCandles(candles);
  const { swingHighs, swingLows } = findSwingPoints(orderedCandles, swingPeriod);
  if (swingHighs.length < 2 || swingLows.length < 2) return null;

  const previousHigh = swingHighs[swingHighs.length - 2];
  const presentHigh = swingHighs[swingHighs.length - 1];
  const previousLow = swingLows[swingLows.length - 2];
  const presentLow = swingLows[swingLows.length - 1];
  const highPairDistance = Math.abs(presentHigh.price - previousHigh.price);
  const lowPairDistance = Math.abs(presentLow.price - previousLow.price);
  const previousSwingRange = Math.abs(previousHigh.price - previousLow.price);
  const presentSwingRange = Math.abs(presentHigh.price - presentLow.price);
  if (highPairDistance > MAX_SWING_PAIR_DISTANCE_POINTS
    || lowPairDistance > MAX_SWING_PAIR_DISTANCE_POINTS
    || previousSwingRange < MIN_SWING_RANGE_POINTS
    || presentSwingRange < MIN_SWING_RANGE_POINTS) {
    return null;
  }

  const upperSwing = previousHigh.price >= presentHigh.price ? previousHigh : presentHigh;
  const lowerSwing = previousLow.price <= presentLow.price ? previousLow : presentLow;
  const previousHighTime = Number(orderedCandles[previousHigh.index]?.time);
  const presentHighTime = Number(orderedCandles[presentHigh.index]?.time);
  const previousLowTime = Number(orderedCandles[previousLow.index]?.time);
  const presentLowTime = Number(orderedCandles[presentLow.index]?.time);
  const highTime = Number(orderedCandles[upperSwing.index]?.time);
  const lowTime = Number(orderedCandles[lowerSwing.index]?.time);
  const width = upperSwing.price - lowerSwing.price;
  if (![previousHighTime, presentHighTime, previousLowTime, presentLowTime, highTime, lowTime].every(Number.isFinite)
    || !Number.isFinite(width) || width <= 0) {
    return null;
  }

  return {
    id: [
      previousHighTime, previousHigh.price, presentHighTime, presentHigh.price,
      previousLowTime, previousLow.price, presentLowTime, presentLow.price,
    ].join(':'),
    high: { time: highTime, price: upperSwing.price },
    low: { time: lowTime, price: lowerSwing.price },
    highPairDistance,
    lowPairDistance,
    previousSwingRange,
    presentSwingRange,
    width,
  };
}

function isRangingMarket(candles, swingPeriod = 1) {
  return getRangeCandidate(candles, swingPeriod) !== null;
}

function normalizeRangeState(state) {
  if (state === undefined || state === null) {
    return { activeRange: null, lastBrokenRangeId: null };
  }
  if (typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('Persisted ranging state must be an object.');
  }

  const activeRange = state.activeRange ?? null;
  const lastBrokenRangeId = state.lastBrokenRangeId ?? null;
  if (lastBrokenRangeId !== null && typeof lastBrokenRangeId !== 'string') {
    throw new Error('Persisted ranging state has an invalid last broken range ID.');
  }
  if (activeRange !== null && (
    typeof activeRange !== 'object'
    || typeof activeRange.id !== 'string'
    || !Number.isFinite(Number(activeRange.high?.time))
    || !Number.isFinite(Number(activeRange.high?.price))
    || !Number.isFinite(Number(activeRange.low?.time))
    || !Number.isFinite(Number(activeRange.low?.price))
    || !Number.isFinite(Number(activeRange.width))
    || Number(activeRange.high.price) <= Number(activeRange.low.price)
  )) {
    throw new Error('Persisted ranging state has invalid active range boundaries.');
  }

  const normalizedActiveRange = activeRange === null ? null : {
    id: activeRange.id,
    high: {
      time: Number(activeRange.high.time),
      price: Number(activeRange.high.price),
    },
    low: {
      time: Number(activeRange.low.time),
      price: Number(activeRange.low.price),
    },
    width: Number(activeRange.width),
  };
  return { activeRange: normalizedActiveRange, lastBrokenRangeId };
}

function getRangeBreakoutSide(range, price) {
  if (price >= range.high.price + RANGE_BREAKOUT_POINTS) return 'above';
  if (price <= range.low.price - RANGE_BREAKOUT_POINTS) return 'below';
  return null;
}

function evaluateRangeState(candles, currentPrice, previousState = null) {
  const price = Number(currentPrice);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error('A valid live market price is required to evaluate the ranging state.');
  }

  const state = normalizeRangeState(previousState);
  if (state.activeRange) {
    const breakoutSide = getRangeBreakoutSide(state.activeRange, price);
    if (!breakoutSide) {
      return { isRanging: true, state, range: state.activeRange, transition: null };
    }
    return {
      isRanging: false,
      state: { activeRange: null, lastBrokenRangeId: state.activeRange.id },
      range: state.activeRange,
      transition: 'breakout',
      breakoutSide,
    };
  }

  const candidate = getRangeCandidate(candles);
  if (!candidate || candidate.id === state.lastBrokenRangeId) {
    return { isRanging: false, state, range: candidate, transition: null };
  }

  const breakoutSide = getRangeBreakoutSide(candidate, price);
  if (breakoutSide) {
    return {
      isRanging: false,
      state: { activeRange: null, lastBrokenRangeId: candidate.id },
      range: candidate,
      transition: 'already_broken',
      breakoutSide,
    };
  }

  return {
    isRanging: true,
    state: { activeRange: candidate, lastBrokenRangeId: state.lastBrokenRangeId },
    range: candidate,
    transition: 'entered',
  };
}

function loadRangeStateStore(filePath = RANGE_STATE_FILE) {
  let serialized;
  try {
    serialized = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`Unable to read persisted ranging state: ${error.message}`);
  }

  let store;
  try {
    store = JSON.parse(serialized);
  } catch (error) {
    throw new Error(`Unable to parse persisted ranging state: ${error.message}`);
  }
  if (!store || typeof store !== 'object' || Array.isArray(store)) {
    throw new Error('Persisted ranging state store must be an object.');
  }
  return store;
}

function saveRangeStateStore(store, filePath = RANGE_STATE_FILE) {
  fs.writeFileSync(filePath, JSON.stringify(store, null, 2), 'utf8');
}

async function refreshRangingMarketState(candles, symbol, interval) {
  const currentPrice = await getLatestPrice(symbol);
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
    throw new Error(`Unable to evaluate ranging state without a live ${symbol} price.`);
  }

  const store = loadRangeStateStore();
  const stateKey = `${symbol}:${interval}`;
  const previousState = normalizeRangeState(store[stateKey]);
  const result = evaluateRangeState(candles, currentPrice, previousState);
  if (JSON.stringify(previousState) !== JSON.stringify(result.state)) {
    store[stateKey] = result.state;
    saveRangeStateStore(store);
  }

  if (result.transition === 'entered') {
    appendTradeLog(
      `📊 Ranging market entered | Symbol=${symbol} | Interval=${interval} | Swing high pair gap=${result.range.highPairDistance.toFixed(2)} points | Swing low pair gap=${result.range.lowPairDistance.toFixed(2)} points | Swing spans=${result.range.previousSwingRange.toFixed(2)} and ${result.range.presentSwingRange.toFixed(2)} points | Range high=${result.range.high.price} | Range low=${result.range.low.price} | Breakout above=${(result.range.high.price + RANGE_BREAKOUT_POINTS).toFixed(2)} or below=${(result.range.low.price - RANGE_BREAKOUT_POINTS).toFixed(2)}`
    );
  } else if (result.transition === 'breakout' || result.transition === 'already_broken') {
    const boundary = result.breakoutSide === 'above'
      ? result.range.high.price + RANGE_BREAKOUT_POINTS
      : result.range.low.price - RANGE_BREAKOUT_POINTS;
    appendTradeLog(
      `${result.transition === 'breakout' ? '📈 Ranging market ended' : 'ℹ️ Range candidate already broken; not activated'} | Symbol=${symbol} | Interval=${interval} | Breakout=${result.breakoutSide} | Price=${currentPrice.toFixed(2)} | Boundary=${boundary.toFixed(2)}`
    );
  }

  return { ...result, currentPrice };
}

function getSignal(candles, swingCandles = candles, rangingOverride = null) {
  const analysis = getSignalAnalysis(candles, swingCandles, rangingOverride);
  if (!analysis.signal && analysis.ranging) {
    console.log(chalk.gray("ℹ️ Skipping entry: ranging market detected (high/low swing spans are at least 1200 points, with high/high and low/low gaps within 800 points; waiting for a 400-point breakout)."));
  } else if (!analysis.signal && analysis.crossovers > 1) {
    console.log(chalk.gray(`ℹ️ Skipping entry: ${analysis.crossovers} SMA crossovers detected in the last 10 candles.`));
  }
  return analysis.signal;
}

function getSignalAnalysis(candles, swingCandles = candles, rangingOverride = null) {
  const orderedCandles = getChronologicalCandles(candles);
  const closes = orderedCandles.map((c) => c.close);
  const sma5 = SMA.calculate({ period: 5, values: closes });
  const sma10 = SMA.calculate({ period: 10, values: closes });
  const alignedSma5 = sma5.slice(sma5.length - sma10.length);
  const spreadHistory = alignedSma5.map((value, index) => value - sma10[index]);
  const crossovers = countMovingAverageCrossovers(orderedCandles, 5, 10, 10);
  const ranging = rangingOverride === null ? isRangingMarket(swingCandles) : Boolean(rangingOverride);
  if (sma5.length < 2 || sma10.length < 2) {
    return { signal: null, candidateSignal: null, signalCandleTime: null, reason: 'Not enough candles to compare the 5-period and 10-period SMAs.', ranging, crossovers, spreadHistory };
  }

  const prev5 = sma5[sma5.length - 2];
  const prev10 = sma10[sma10.length - 2];
  const last5 = sma5[sma5.length - 1];
  const last10 = sma10[sma10.length - 1];
  const spread = last5 - last10;
  const spreadPercent = last10 !== 0 ? (spread / last10) * 100 : null;
  const candidateSignal = prev5 < prev10 && last5 > last10
    ? 'BUY'
    : prev5 > prev10 && last5 < last10
      ? 'SELL'
      : null;
  const signalCandleTime = Number(orderedCandles[orderedCandles.length - 1]?.time);
  const signalEvent = {
    candidateSignal,
    signalCandleTime: Number.isFinite(signalCandleTime) ? signalCandleTime : null,
  };

  if (ranging) {
    return { signal: null, ...signalEvent, reason: 'The swing filter detects a ranging market.', ranging, crossovers, last5, last10, spread, spreadPercent, spreadHistory };
  }
  if (crossovers > 1) {
    return { signal: null, ...signalEvent, reason: `There were ${crossovers} SMA crossovers in the last 10 candles; the bot skips choppy signals.`, ranging, crossovers, last5, last10, spread, spreadPercent, spreadHistory };
  }

  if (prev5 < prev10 && last5 > last10) {
    return { signal: 'BUY', ...signalEvent, reason: 'A fresh bullish SMA crossover is present.', ranging, crossovers, last5, last10, spread, spreadPercent, spreadHistory };
  }
  if (prev5 > prev10 && last5 < last10) {
    return { signal: 'SELL', ...signalEvent, reason: 'A fresh bearish SMA crossover is present.', ranging, crossovers, last5, last10, spread, spreadPercent, spreadHistory };
  }
  return { signal: null, ...signalEvent, reason: 'Waiting for a fresh 5/10 SMA crossover.', ranging, crossovers, last5, last10, spread, spreadPercent, spreadHistory };
}

function calculateTradeProximity(spreadHistory, signal = null) {
  const spreads = Array.isArray(spreadHistory)
    ? spreadHistory.filter(Number.isFinite).slice(-10)
    : [];
  if (spreads.length === 0) {
    return { score: 0, side: signal, gapTrend: 'unavailable', normalizedGapPercent: null };
  }

  const currentSpread = spreads[spreads.length - 1];
  const previousSpread = spreads.length > 1 ? spreads[spreads.length - 2] : null;
  const currentGap = Math.abs(currentSpread);
  const previousGap = previousSpread === null ? null : Math.abs(previousSpread);
  const widestRecentGap = Math.max(...spreads.map(Math.abs));
  const normalizedGapPercent = widestRecentGap === 0 ? 0 : (currentGap / widestRecentGap) * 100;
  const score = signal
    ? 100
    : Math.max(0, Math.min(100, Math.round(100 - normalizedGapPercent)));
  const side = signal || (
    currentSpread > 0 ? 'SELL'
      : currentSpread < 0 ? 'BUY'
        : previousSpread > 0 ? 'SELL'
          : previousSpread < 0 ? 'BUY' : null
  );
  const gapTrend = previousGap === null
    ? 'unavailable'
    : currentGap < previousGap
      ? 'narrowing'
      : currentGap > previousGap
        ? 'widening'
        : 'unchanged';

  return { score, side, gapTrend, normalizedGapPercent };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestViaAlternateDns(originalUrl, axiosConfig = {}) {
  try {
    const u = new URL(originalUrl);
    const hostname = u.hostname;
    const resolver = new dns.Resolver();
    resolver.setServers(['8.8.8.8', '1.1.1.1']);
    const addrs = await resolver.resolve4(hostname);
    if (!addrs || addrs.length === 0) throw new Error('No A records from alternate DNS');
    const ip = addrs[0];
    const newUrl = originalUrl.replace(hostname, ip);

    // ensure Host header and SNI servername for TLS
    axiosConfig.headers = axiosConfig.headers || {};
    axiosConfig.headers.Host = hostname;
    axiosConfig.httpsAgent = new https.Agent({ servername: hostname });

    return await axios({ url: newUrl, ...axiosConfig });
  } catch (err) {
    throw err;
  }
}

async function cancelAllOrders() {
  try {
    await bybitRequest("POST", "/v5/order/cancel-all", {
      category: "linear",
      symbol: currentSymbol,
    });
    console.log(chalk.yellow("🧹 Cancelled existing open orders (TP/SL)"));
    lastPositionClosedAt = Date.now();
  } catch (e) {
    console.error("⚠️ Failed to cancel open orders:", e.message);
  }
}

async function setLeverageIfPossible(requestFn = bybitRequest) {
  try {
    await requestFn("POST", "/v5/position/set-leverage", {
      category: "linear",
      symbol: currentSymbol,
      buyLeverage: String(LEVERAGE),
      sellLeverage: String(LEVERAGE),
    });
    console.log(chalk.green(`✅ Leverage set to ${LEVERAGE}x`));
    return true;
  } catch (e) {
    const isAlreadySet = e.message?.includes('leverage not modified') || e.response?.data?.retCode === 110043;
    if (isAlreadySet) {
      console.log(chalk.yellow('ℹ️ Leverage already set or unchanged, continuing.'));
      return true;
    }
    console.warn(chalk.yellow(`⚠️ Leverage change skipped: ${e.message}`));
    return false;
  }
}

async function openPosition(side) {
  try {
    await cancelAllOrders();

    const secondsSinceLastClose = (Date.now() - lastPositionClosedAt) / 1000;
    if (secondsSinceLastClose < 60 && lastPositionClosedAt !== 0) {
      const waitMs = (60 - secondsSinceLastClose) * 1000;
      console.log(chalk.gray(`⏳ Waiting ${Math.ceil(waitMs / 1000)}s before opening new position...`));
      await sleep(waitMs);
    }

    const bybitSide = toBybitSide(side);
    await setLeverageIfPossible();

    const price = await getLatestPrice(currentSymbol);
    if (!price || price <= 0) {
      console.log(chalk.red('❌ Could not retrieve market price; aborting entry.'));
      return;
    }

    const availableBalance = await getWalletBalance();
    const scaledQty = getScaledPositionQty();
    const maxQty = calculateMaxQty(availableBalance, price);
    const orderQty = Math.min(scaledQty, maxQty);

    if (orderQty <= 0) {
      appendTradeLog(`❌ Entry Failed: Insufficient balance (${availableBalance} USDT) at price ${price}`);
      console.log(chalk.red(`❌ Insufficient available balance (${availableBalance} USDT) for any size at price ${price}.`));
      return;
    }

    if (orderQty < scaledQty) {
      appendTradeLog(`⚠️ Qty reduced: ${scaledQty} → ${orderQty} (balance: ${availableBalance} USDT)`);
      console.log(chalk.yellow(`⚠️ Reducing order qty from ${scaledQty} to ${orderQty} due to available balance ${availableBalance} USDT`));
    }

    appendTradeLog(`📍 Entry Price: ${price} | Qty: ${orderQty} | Side: ${side}`);
    console.log(`🚀 Opening ${side} (${orderQty}) with available balance ${availableBalance} USDT`);
    await bybitRequest("POST", "/v5/order/create", {
      category: "linear",
      symbol: currentSymbol,
      side: bybitSide,
      orderType: "Market",
      qty: String(orderQty),
    });

    console.log("⏳ Waiting for entry price...");
    await sleep(30000);

    let entryPrice = 0;
    let actualQty = 0;
    for (let i = 0; i < 6; i += 1) {
      const positionInfo = await bybitRequest("GET", "/v5/position/list", {
        category: "linear",
        symbol: currentSymbol,
        settleCoin: "USDT",
      });
      const position = extractPositionForSymbol(positionInfo, currentSymbol);
      entryPrice = parsePositionEntryPrice(position);
      actualQty = parsePositionQty(position);
      if (entryPrice > 0 && actualQty > 0) break;
      console.log(chalk.gray("⏳ Waiting for Bybit to confirm entry price..."));
      await sleep(3000);
    }

    if (!entryPrice || actualQty <= 0) {
      appendTradeLog(`❌ Entry Failed: No entry price confirmed after retries`);
      console.error(chalk.red("❌ No entry price or filled position found after retries, skipping TP/SL placement."));
      currentPosition = null;
      return;
    }

    appendTradeLog(`✅ Entry Filled: ${side} | Price: ${entryPrice} | Qty: ${actualQty}`);
    console.log(chalk.green(`✅ ${side} MARKET order success @ ${entryPrice} with qty ${actualQty}`));
    await sleep(8000);

    appendTradeLog(`🔄 Placing TP/SL orders...`);
    console.log(chalk.yellow(`🔄 Placing TP/SL orders for ${side} position...`));
    const { tp, sl, qty80, remainingQty } = await placeTP_SL(side, entryPrice, actualQty);
    
    if (tp === 0 || sl === 0) {
      appendTradeLog(`❌ TP/SL Failed: TP=${tp}, SL=${sl} - Position at risk!`);
      console.error(chalk.red(`❌ TP/SL placement FAILED! TP=${tp}, SL=${sl}`));
      currentPosition = null;
      return;
    }

    appendTradeLog(`✅ TP/SL Set: TP=${tp} | SL=${sl} | Trail-Qty=${qty80} | Rem=${remainingQty}`);
    console.log(`✅ ${side} opened @ ${entryPrice} | 🎯 TP: ${tp.toFixed(2)} | 🛑 SL: ${sl.toFixed(2)} | TP80:${qty80} rem:${remainingQty}`);

    currentPosition = side;
    monitorTrailingStop(side, entryPrice, tp, sl, remainingQty);
  } catch (e) {
    appendTradeLog(`❌ Exception during entry: ${e.message}`);
    console.error("❌ Failed to open position:", e.message);
  }
}

async function placeTP_SL(side, entryPrice, orderQty) {
  let tp = 0;
  let sl = 0;

  try {
    const opposite = side === "BUY" ? "SELL" : "BUY";
    const levels = getDistanceBasedLevels(side, entryPrice);
    tp = levels.tp;
    sl = levels.sl;

    const { tpQty, slQty, remainingQty, tpOrder, slOrder } = buildSlTpOrders({
      side,
      entryPrice,
      qty: orderQty,
      tpPercent: TP_PERCENT,
      slPercent: SL_PERCENT,
    });

    if (remainingQty === 0) {
      console.log(chalk.yellow('⚠️ Order quantity too small for partial TP; using full position for TP and SL protection.'));
    }

    console.log(`🎯 TP: ${tp} | 🛑 SL: ${sl}`);

    const tpResp = await bybitRequest("POST", "/v5/order/create", tpOrder);
    await bybitRequest("POST", "/v5/order/create", slOrder);

    return { tp, sl, qty80: tpQty, remainingQty, tpOrderId: tpResp?.orderId || null };
  } catch (e) {
    const errorMsg = e.response?.data?.retMsg || e.message || 'Unknown error';
    appendTradeLog(`❌ TP/SL Error: ${errorMsg}`);
    console.error(chalk.red(`⚠️ Failed to place TP/SL orders: ${errorMsg}`));
    console.error("Full error:", e);
    return { tp: 0, sl: 0, qty80: 0, remainingQty: 0 };
  }
}

function getTrailingStopPrice(side, currentPrice, points) {
  const pointValue = Number((Math.abs(points) * TRAILING_POINT_SIZE).toFixed(PRICE_PRECISION));
  if (side === "BUY") {
    return Number((currentPrice - pointValue).toFixed(PRICE_PRECISION));
  }
  return Number((currentPrice + pointValue).toFixed(PRICE_PRECISION));
}

function getNextTrailingStopPrice(side, currentPrice, points, lastStopPrice = null) {
  const nextStopPrice = getTrailingStopPrice(side, currentPrice, points);

  if (lastStopPrice === null) {
    return nextStopPrice;
  }

  if (side === "BUY") {
    const profitMove = nextStopPrice - lastStopPrice;
    if (profitMove < MIN_TRAILING_UPDATE_POINTS) {
      return lastStopPrice;
    }
    return Math.max(lastStopPrice, nextStopPrice);
  }

  const profitMove = lastStopPrice - nextStopPrice;
  if (profitMove < MIN_TRAILING_UPDATE_POINTS) {
    return lastStopPrice;
  }
  return Math.min(lastStopPrice, nextStopPrice);
}

async function monitorTrailingStop(side, entryPrice, tp, sl, remainingQty = 0) {
  try {
    console.log(chalk.gray("📈 Monitoring trailing stop..."));

    const triggerPrice = side === "BUY"
      ? entryPrice + (tp - entryPrice) * TRAILING_TRIGGER_RATIO
      : entryPrice - (entryPrice - tp) * TRAILING_TRIGGER_RATIO;

    console.log(chalk.yellow(`⏱️ Trailing activation threshold: ${triggerPrice.toFixed(8)}`));

    let lastStopPrice = null;
    let partialTpClosed = false;
    let stopGapPoints = TRAILING_STOP_POINTS_ACTIVE;
    let trailActivatedForThisPosition = false;

    while (currentPosition === side) {
      let positionInfo;
      for (let a = 1; a <= 3; a += 1) {
        try {
          positionInfo = await bybitRequest("GET", "/v5/position/list", {
            category: "linear",
            symbol: currentSymbol,
            settleCoin: "USDT",
          });
          break;
        } catch (err) {
          const isNetworkErr = err.code === 'ENOTFOUND' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'EAI_AGAIN';
          if (isNetworkErr && a < 3) {
            await sleep(500 * Math.pow(2, a - 1));
            continue;
          }
          throw err;
        }
      }

      const position = extractPositionForSymbol(positionInfo, currentSymbol);
      const posRemaining = parsePositionQty(position);

      if (posRemaining <= 0) {
        appendTradeLog(`✅ Position Closed | Profit/Loss Realized`);
        console.log(chalk.gray("ℹ️ Position fully closed; stopping trailing monitor."));
        currentPosition = null;
        break;
      }

      let tickerData;
      for (let a = 1; a <= 3; a += 1) {
        try {
          const resp = await axios.get(`${BYBIT_BASE_URL}/v5/market/tickers`, { params: { symbol: currentSymbol, category: 'linear' }, timeout: 8000 });
          tickerData = resp.data;
          break;
        } catch (err) {
          const isNetworkErr = err.code === 'ENOTFOUND' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'EAI_AGAIN';
          if (isNetworkErr && a < 3) {
            await sleep(500 * Math.pow(2, a - 1));
            continue;
          }
          throw err;
        }
      }

      const ticker = extractTickerFromResponse(tickerData);
      const price = parseTickerPrice(ticker);
      if (!price) {
        await sleep(5000);
        continue;
      }

      const reachedTrigger = (side === "BUY" && price >= triggerPrice) || (side === "SELL" && price <= triggerPrice);
      if (!reachedTrigger) {
        await sleep(5000);
        continue;
      }

      if (!trailActivatedForThisPosition) {
        successfulTrailActivations += 1;
        trailActivatedForThisPosition = true;
        appendTradeLog(`✅ Trail activation #${successfulTrailActivations}: ${side} position reached trigger at ${price.toFixed(2)}`);
        console.log(chalk.green(`✅ Successful trailing activation #${successfulTrailActivations} for ${side} at ${price.toFixed(2)}`));
      }

      if ((side === "BUY" && price >= tp) || (side === "SELL" && price <= tp)) {
        partialTpClosed = true;
        stopGapPoints = TRAILING_STOP_POINTS_REMAINING;
      }

      const nextStopPrice = getNextTrailingStopPrice(side, price, stopGapPoints, lastStopPrice);
      if (lastStopPrice === null || Math.abs(nextStopPrice - lastStopPrice) >= 0.01) {
        await cancelAllOrders();

        const stopOrder = buildExitOrderParams(side, nextStopPrice, posRemaining, "SL");
        stopOrder.orderFilter = "Order";
        stopOrder.positionIdx = 0;

        await bybitRequest("POST", "/v5/order/create", stopOrder);
        lastStopPrice = nextStopPrice;

        appendTradeLog(`📍 Trail SL: Price=${price} | SL=${nextStopPrice} | Gap=${stopGapPoints}pts | Qty=${formatQty(posRemaining)}`);
        console.log(chalk.cyan(`🛑 Trailing SL ${stopGapPoints} points behind price for ${formatQty(posRemaining)} @ ${nextStopPrice.toFixed(8)}`));
      }

      await sleep(5000);
    }
  } catch (e) {
    console.error("⚠️ Error in trailing stop monitor:", e.message);
    fs.appendFileSync("signals.log", `[${new Date().toISOString()}] ❌ trailing-monitor error: ${e.message}\n`);
  }
}

async function recordBlockedTradeAtEarlyCheck(reason) {
  try {
    const candles = await getCandles(currentInterval, currentSymbol);
    const rangeState = await refreshRangingMarketState(candles, currentSymbol, currentInterval);
    const analysis = getSignalAnalysis(candles, candles, rangeState.isRanging);
    if (analysis.candidateSignal && !analysis.signal) {
      recordBlockedTrade(analysis.ranging ? 'ranging_market' : 'crossover_limit', analysis);
    } else if (analysis.signal) {
      recordBlockedTrade(reason, analysis);
    }
  } catch (error) {
    console.error(`⚠️ Unable to count blocked trade during ${reason} check:`, error.message);
  }
}

async function tradingWatcher() {
  try {
    const lockoutReason = getTradingLockoutReason();
    if (lockoutReason) {
      await recordBlockedTradeAtEarlyCheck('trading_lockout');
      appendTradeLog(`⏸️ Trading disabled: ${lockoutReason}.`);
      return;
    }

    const marketGate = await refreshFiveHourMarketGate();
    if (!marketGate.allowed) {
      await recordBlockedTradeAtEarlyCheck('market_gate');
      return;
    }

    const candles = await getCandles();
    const rangeState = await refreshRangingMarketState(candles, currentSymbol, currentInterval);
    const signalAnalysis = getSignalAnalysis(candles, candles, rangeState.isRanging);
    const signal = signalAnalysis.signal;

    if (signalAnalysis.candidateSignal && !signal) {
      recordBlockedTrade(signalAnalysis.ranging ? 'ranging_market' : 'crossover_limit', signalAnalysis);
    }

    const timeSinceLastTrade = (Date.now() - lastTradeTime) / 1000;
    if (timeSinceLastTrade < 1800) {
      if (signal) recordBlockedTrade('cooldown', signalAnalysis);
      const remaining = Math.ceil((1800 - timeSinceLastTrade) / 60);
      console.log(chalk.gray(`⏳ Cooldown active (${remaining}m left before next trade)...`));
      return;
    }

    if (signal && signal === currentPosition) {
      recordBlockedTrade('same_side_position', signalAnalysis);
    }
    if (signal && isOpeningPosition) {
      recordBlockedTrade('position_opening', signalAnalysis);
    }

    if (signal && signal !== currentPosition && !isOpeningPosition) {
      appendTradeLog(`🚀 [Signal] ${signal} detected. Waiting ${CONFIRMATION_WAIT / 1000}s for confirmation...`);
      console.log(chalk.magenta(`[Signal] ${signal} detected. Waiting ${CONFIRMATION_WAIT / 1000}s for confirmation...`));
      await sleep(CONFIRMATION_WAIT);
      const newCandles = await getCandles();
      const confirmationRangeState = await refreshRangingMarketState(newCandles, currentSymbol, currentInterval);
      const confirmSignal = getSignal(newCandles, newCandles, confirmationRangeState.isRanging);

      if (confirmSignal === signal) {
        appendTradeLog(`✅ [Confirmed] ${signal} still valid after ${CONFIRMATION_WAIT / 1000}s. Opening position...`);
        console.log(chalk.green(`[Confirmed] ${signal} still valid after ${CONFIRMATION_WAIT / 1000}s.`));
        isOpeningPosition = true;
        try {
          await openPosition(signal);
          lastTradeTime = Date.now();
        } finally {
          isOpeningPosition = false;
        }
      } else {
        recordBlockedTrade('confirmation_failed', signalAnalysis);
        appendTradeLog(`⚠️ [Ignored] ${signal} invalidated after ${CONFIRMATION_WAIT / 1000}s. No trade placed.`);
        console.log(chalk.gray(`[Ignored] ${signal} invalidated after ${CONFIRMATION_WAIT / 1000}s.`));
      }
    } else if (isOpeningPosition) {
      console.log(chalk.gray("Position opening in progress... skipping new signals"));
    } else {
      console.log("ℹ️ No new SMA crossover signal.");
    }
  } catch (e) {
    console.error("⚠️ Watcher error:", e.message);
  }
}



function startTradingWatcher(symbol = SYMBOL, interval = INTERVAL, quantity = configuredQty) {
  if (watcherInterval) {
    console.log("⚠️ Watcher already running");
    return;
  }
  if (!/^[A-Z0-9]+$/.test(symbol)) {
    throw new Error('Invalid trading symbol');
  }
  if (!Object.prototype.hasOwnProperty.call(INTERVAL_MS, interval)) {
    throw new Error('Invalid trading interval');
  }
  if (quantity !== undefined && quantity !== null) {
    setTradingQty(quantity);
  }
  currentSymbol = symbol;
  currentInterval = interval;
  console.log("🚀 Starting trading watcher...");

  // Sync server time once at startup
  syncServerTime().catch(err => console.error("Time sync failed:", err.message));

  tradingWatcher(); // ✅ run immediately once on startup
  // Poll at least every interval (or 70s for shorter intervals)
  const pollInterval = Math.max(CONFIRMATION_WAIT / 2, 70 * 1000);
  watcherInterval = setInterval(tradingWatcher, pollInterval);
}

function stopTradingWatcher() {
  if (watcherInterval) {
    clearInterval(watcherInterval);
    watcherInterval = null;
    console.log("🛑 Trading watcher stopped");
  }
}

module.exports = {
  startTradingWatcher,
  stopTradingWatcher,
  setLeverageIfPossible,
  buildExitOrderParams,
  buildSlTpOrders,
  extractPositionForSymbol,
  parsePositionEntryPrice,
  parsePositionQty,
  setTradingQty,
  getScaledPositionQty,
  bybitRequest,
  placeTP_SL,
  getTrailingStopPrice,
  getNextTrailingStopPrice,
  getTradingLockoutReason,
  summarizeBlockedTrades,
  calculateTradeProximity,
  getWatWindowStart,
  getFiveHourRange,
  evaluateFiveHourMarket,
  evaluateMarketGateAtTime,
  recheckMarketGateNow,
  getTradeReadiness,
  getChronologicalCandles,
  findSwingPoints,
  isRangingMarket,
  getRangeCandidate,
  evaluateRangeState,
  loadRangeStateStore,
  saveRangeStateStore,
  getSignal,
  getSignalAnalysis,
};
