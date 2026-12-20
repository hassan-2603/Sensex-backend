import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import { CandleSeriesType } from '../services/market/candleBuilder.js';
import { MarketDataService } from '../services/market/marketDataService.js';
import { getIstDateString } from '../utils/time.js';

interface PublicSensexCache {
  fetchedAt: number;
  ltp: string | null;
  open: string | null;
  high: string | null;
  low: string | null;
  prevClose: string | null;
  change: string | null;
  changePct: string | null;
  lastUpdatedAt: string | null;
  candles: Array<{
    time: number;
    minuteStart: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    isComplete: boolean;
    source: string;
  }>;
}

let publicCache: PublicSensexCache | null = null;

/**
 * Fetches real BSE SENSEX (^BSESN) 1-minute intraday candles & quote from public market feed
 * strictly for dashboard display when Zebu live WebSocket is not streaming yet (e.g. pre-login or after-hours).
 * Never fabricates data and never drives automated order execution.
 */
async function fetchPublicSensexFeed(): Promise<PublicSensexCache | null> {
  if (publicCache && Date.now() - publicCache.fetchedAt < 15_000) {
    return publicCache;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(
      'https://query1.finance.yahoo.com/v8/finance/chart/%5EBSESN?interval=1m&range=1d',
      {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: controller.signal,
      }
    );
    clearTimeout(timer);
    if (!res.ok) return publicCache;

    const json = (await res.json()) as {
      chart?: {
        result?: Array<{
          meta?: {
            regularMarketPrice?: number;
            chartPreviousClose?: number;
            previousClose?: number;
            regularMarketDayHigh?: number;
            regularMarketDayLow?: number;
            regularMarketTime?: number;
          };
          timestamp?: number[];
          indicators?: {
            quote?: Array<{
              open?: Array<number | null>;
              high?: Array<number | null>;
              low?: Array<number | null>;
              close?: Array<number | null>;
              volume?: Array<number | null>;
            }>;
          };
        }>;
      };
    };

    const result = json.chart?.result?.[0];
    if (!result) return publicCache;

    const meta = result.meta ?? {};
    const timestamps = result.timestamp ?? [];
    const q = result.indicators?.quote?.[0] ?? {};
    const opens = q.open ?? [];
    const highs = q.high ?? [];
    const lows = q.low ?? [];
    const closes = q.close ?? [];
    const vols = q.volume ?? [];

    const candles: PublicSensexCache['candles'] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const o = opens[i];
      const h = highs[i];
      const l = lows[i];
      const c = closes[i];
      if (o == null || h == null || l == null || c == null) continue;
      candles.push({
        time: timestamps[i],
        minuteStart: new Date(timestamps[i] * 1000).toISOString(),
        open: Number(o.toFixed(2)),
        high: Number(h.toFixed(2)),
        low: Number(l.toFixed(2)),
        close: Number(c.toFixed(2)),
        volume: vols[i] ?? 0,
        isComplete: i < timestamps.length - 1,
        source: 'BSE_MARKET_FEED',
      });
    }

    const firstOpen = candles.length > 0 ? candles[0].open : null;
    const ltpNum = meta.regularMarketPrice ?? (candles.length > 0 ? candles[candles.length - 1].close : null);
    const prevCloseNum = meta.previousClose ?? meta.chartPreviousClose ?? null;
    const highNum = meta.regularMarketDayHigh ?? (candles.length > 0 ? Math.max(...candles.map((c) => c.high)) : null);
    const lowNum = meta.regularMarketDayLow ?? (candles.length > 0 ? Math.min(...candles.map((c) => c.low)) : null);

    let change: string | null = null;
    let changePct: string | null = null;
    if (ltpNum != null && prevCloseNum != null && prevCloseNum > 0) {
      const diff = ltpNum - prevCloseNum;
      change = diff.toFixed(2);
      changePct = ((diff / prevCloseNum) * 100).toFixed(2);
    }

    publicCache = {
      fetchedAt: Date.now(),
      ltp: ltpNum != null ? ltpNum.toFixed(2) : null,
      open: firstOpen != null ? firstOpen.toFixed(2) : null,
      high: highNum != null ? highNum.toFixed(2) : null,
      low: lowNum != null ? lowNum.toFixed(2) : null,
      prevClose: prevCloseNum != null ? prevCloseNum.toFixed(2) : null,
      change,
      changePct,
      lastUpdatedAt: meta.regularMarketTime
        ? new Date(meta.regularMarketTime * 1000).toISOString()
        : new Date().toISOString(),
      candles,
    };

    return publicCache;
  } catch {
    return publicCache;
  }
}

export function createMarketRouter(marketData: MarketDataService): Router {
  const router = Router();

  router.get('/sensex', async (_req, res) => {
    const live = marketData.getLiveSensexSnapshot();
    if (live.available && live.ltp) {
      res.json(live);
      return;
    }

    const fallback = await fetchPublicSensexFeed();
    if (fallback && fallback.ltp) {
      res.json({
        ...live,
        available: true,
        exchange: 'BSE',
        tradingSymbol: 'SENSEX',
        ltp: fallback.ltp,
        open: fallback.open,
        high: fallback.high,
        low: fallback.low,
        prevClose: fallback.prevClose,
        change: fallback.change,
        changePct: fallback.changePct,
        lastUpdatedAt: fallback.lastUpdatedAt,
      });
      return;
    }

    res.json(live);
  });

  router.get('/candles', async (req, res) => {
    const series = (req.query.series === 'SYNTHETIC_SENSEX' ? 'SYNTHETIC_SENSEX' : 'ACTUAL_SENSEX') as CandleSeriesType;

    const rawBars = await marketData.getOrLoadCandles(series);

    const byTime = new Map<
      number,
      {
        time: number;
        minuteStart: string;
        open: number;
        high: number;
        low: number;
        close: number;
        volume: number;
        isComplete: boolean;
        source: string;
      }
    >();

    for (const c of rawBars) {
      const timeSec = Math.floor(c.minuteStart.getTime() / 1000);
      byTime.set(timeSec, {
        time: timeSec,
        minuteStart: c.minuteStart.toISOString(),
        open: Number(c.open.toFixed(2)),
        high: Number(c.high.toFixed(2)),
        low: Number(c.low.toFixed(2)),
        close: Number(c.close.toFixed(2)),
        volume: c.volume,
        isComplete: c.isComplete,
        source: c.source,
      });
    }

    const candles = Array.from(byTime.values()).sort((a, b) => a.time - b.time);

    // Fetch Signal & Entry/Exit markers across all loaded days so historical entries/exits render on continuous charts
    const markers: Array<{
      time: number;
      position: 'aboveBar' | 'belowBar';
      color: string;
      shape: 'arrowUp' | 'arrowDown' | 'circle';
      text: string;
    }> = [];
    if (candles.length > 0) {
      const earliestMs = candles[0].time * 1000;
      const earliestDate = new Date(earliestMs);
      try {
        const [signals, positions] = await Promise.all([
          prisma.tradingSignals.findMany({
            where: { accepted: true, candleMinuteStart: { gte: earliestDate } },
            orderBy: { detectedAt: 'asc' },
          }),
          prisma.positions.findMany({
            where: { openedAt: { gte: earliestDate } },
            orderBy: { openedAt: 'asc' },
          }),
        ]);

        for (const sig of signals) {
          const t = Math.floor(sig.candleMinuteStart.getTime() / 60_000) * 60;
          markers.push({
            time: t,
            position: sig.signalType === 'CE' ? 'belowBar' : 'aboveBar',
            color: sig.signalType === 'CE' ? '#16a34a' : '#dc2626',
            shape: sig.signalType === 'CE' ? 'arrowUp' : 'arrowDown',
            text: `${sig.signalType} Signal`,
          });
        }

        // Group entry/exit markers by tradingDate so multi-strike legs produce clean markers per day
        const byDate = new Map<string, typeof positions>();
        for (const p of positions) {
          const arr = byDate.get(p.tradingDate) ?? [];
          arr.push(p);
          byDate.set(p.tradingDate, arr);
        }

        for (const dayPositions of byDate.values()) {
          const firstPos = dayPositions[0];
          const entryBucket = Math.floor(firstPos.openedAt.getTime() / 60_000) * 60;
          markers.push({
            time: entryBucket,
            position: 'belowBar',
            color: '#0f766e',
            shape: 'circle',
            text: `Entry (${dayPositions.length}L)`,
          });

          const closedPositions = dayPositions.filter((p) => !p.isOpen && p.closedAt);
          if (closedPositions.length > 0) {
            const lastClosed = closedPositions[closedPositions.length - 1];
            const exitBucket = Math.floor(lastClosed.closedAt!.getTime() / 60_000) * 60;
            markers.push({
              time: exitBucket,
              position: 'aboveBar',
              color: '#111827',
              shape: 'circle',
              text: `Exit (${lastClosed.exitReason ?? 'CLOSED'})`,
            });
          }
        }
      } catch {
        // non-fatal
      }
    }

    markers.sort((a, b) => a.time - b.time);

    // Build per-day trigger levels (09:15 Open Ref, CE +0.5%, PE -0.5%) strictly scoped to each day's candles
    const dailyLevels: Array<{
      tradingDate: string;
      startTime: number;
      endTime: number;
      openRef: number | null;
      ceTrigger: number;
      peTrigger: number;
      isToday: boolean;
    }> = [];

    if (candles.length > 0) {
      try {
        const dayBounds = new Map<string, { startTime: number; endTime: number }>();
        for (const c of candles) {
          const istDate = getIstDateString(new Date(c.time * 1000));
          const cur = dayBounds.get(istDate);
          if (!cur) {
            dayBounds.set(istDate, { startTime: c.time, endTime: c.time });
          } else {
            if (c.time < cur.startTime) cur.startTime = c.time;
            if (c.time > cur.endTime) cur.endTime = c.time;
          }
        }

        const todayIst = getIstDateString();
        const tradingDays = await prisma.tradingDays.findMany({
          where: {
            tradingDate: { in: Array.from(dayBounds.keys()) },
            ceTrigger: { not: null },
            peTrigger: { not: null },
          },
          orderBy: { tradingDate: 'asc' },
        });

        for (const td of tradingDays) {
          const bounds = dayBounds.get(td.tradingDate);
          if (!bounds || !td.ceTrigger || !td.peTrigger) continue;
          dailyLevels.push({
            tradingDate: td.tradingDate,
            startTime: bounds.startTime,
            endTime: bounds.endTime,
            openRef: td.dayOpenSynthetic ? Number(td.dayOpenSynthetic.toString()) : null,
            ceTrigger: Number(td.ceTrigger.toString()),
            peTrigger: Number(td.peTrigger.toString()),
            isToday: td.tradingDate === todayIst,
          });
        }
      } catch {
        // non-fatal
      }
    }

    res.json({ series, candles, markers, dailyLevels });
  });

  router.get('/option-chain', (_req, res) => {
    const contracts = marketData.instrumentMaster.getCachedContracts().map((c) => {
      const quote = marketData.getOptionQuoteByToken(c.token);
      return {
        exchange: c.exchange,
        token: c.token,
        tradingSymbol: c.tradingSymbol,
        optionType: c.optionType,
        strike: c.strike,
        expiryDate: c.expiryDate,
        lotSize: c.lotSize,
        tickSize: c.tickSize.toString(),
        isEnabled: c.isEnabled,
        ltp: quote?.ltp.toFixed(2) ?? null,
        quoteTimestamp: quote?.timestamp.toISOString() ?? null,
      };
    });
    res.json({
      count: contracts.length,
      lastRefreshedAt: marketData.instrumentMaster.getLastRefreshedAt()?.toISOString() ?? null,
      contracts,
    });
  });

  router.get('/status', (_req, res) => {
    res.json(marketData.getMarketStatus());
  });

  return router;
}
