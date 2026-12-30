const FIVE_MINUTE_MS = 5 * 60 * 1000;
const FIFTY_MINUTE_MS = 50 * 60 * 1000;
const CANDLES_PER_FIFTY_MINUTES = FIFTY_MINUTE_MS / FIVE_MINUTE_MS;

function aggregateFiveMinuteCandles(candles, now = Date.now()) {
  const buckets = new Map();
  const orderedCandles = [...candles]
    .filter((candle) => Number.isFinite(Number(candle?.time)))
    .sort((a, b) => Number(a.time) - Number(b.time));

  for (const candle of orderedCandles) {
    const time = Number(candle.time);
    if (time % FIVE_MINUTE_MS !== 0) continue;
    const bucketTime = Math.floor(time / FIFTY_MINUTE_MS) * FIFTY_MINUTE_MS;
    if (bucketTime + FIFTY_MINUTE_MS > now) continue;

    if (!buckets.has(bucketTime)) buckets.set(bucketTime, new Map());
    buckets.get(bucketTime).set(time, candle);
  }

  return Array.from(buckets.entries())
    .filter(([, bucket]) => bucket.size === CANDLES_PER_FIFTY_MINUTES)
    .map(([time, bucket]) => {
      const source = Array.from(bucket.values()).sort((a, b) => Number(a.time) - Number(b.time));
      const isComplete = source.every((candle, index) => Number(candle.time) === time + index * FIVE_MINUTE_MS);
      if (!isComplete) return null;

      const highs = source.map((candle) => Number(candle.high));
      const lows = source.map((candle) => Number(candle.low));
      const volumes = source.map((candle) => Number(candle.volume));
      return {
        time,
        open: Number(source[0].open),
        high: Math.max(...highs),
        low: Math.min(...lows),
        close: Number(source[source.length - 1].close),
        ...(volumes.every(Number.isFinite) ? { volume: volumes.reduce((sum, volume) => sum + volume, 0) } : {}),
      };
    })
    .filter(Boolean);
}

module.exports = { aggregateFiveMinuteCandles };
