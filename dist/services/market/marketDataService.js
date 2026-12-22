import { EventEmitter } from 'events';
import { prisma } from '../../db/prisma.js';
import { calculateSensexAtmStrike, Decimal } from '../../utils/decimal.js';
import { floorToMinute, getIstDateString, getIstParts, istToUtcDate, MARKET_CLOSE_MIN, MARKET_OPEN_MIN, } from '../../utils/time.js';
import { auditLogger } from '../audit/auditLogger.js';
import { CandleBuilder } from './candleBuilder.js';
import { computeSyntheticSensex } from './syntheticParity.js';
export class MarketDataService extends EventEmitter {
    brokerClient;
    zebuAccount;
    zebuWs;
    instrumentMaster;
    candleBuilder = new CandleBuilder();
    sensexTick = null;
    optionQuotesByToken = new Map();
    latestParity = null;
    lockedParityStrike = null;
    lockedParityExpiry = null;
    parityPolicy = 'FIXED_0915_ATM';
    activePositionTokens = new Set();
    lastSyntheticSensexEmitMs = 0;
    constructor(brokerClient, zebuAccount, zebuWs, instrumentMaster) {
        super();
        this.brokerClient = brokerClient;
        this.zebuAccount = zebuAccount;
        this.zebuWs = zebuWs;
        this.instrumentMaster = instrumentMaster;
        this.wireWebSocketEvents();
    }
    getMarketSessionInfo() {
        if ('getMarketDataSession' in this.zebuAccount) {
            const info = this.zebuAccount.getMarketDataSession();
            if (info) {
                this.brokerClient.setAuthMode?.(info.session.authMode);
            }
            return info;
        }
        const s = this.zebuAccount.getActiveSession();
        if (!s)
            return null;
        this.brokerClient.setAuthMode?.(s.authMode);
        return { session: s, client: this.brokerClient, accountSlot: 1 };
    }
    wireWebSocketEvents() {
        this.zebuWs.on('connected', () => {
            void auditLogger.log('SUCCESS', 'MARKET', 'Zebu market-data WebSocket connected');
            this.emit('status_change', this.getMarketStatus());
        });
        this.zebuWs.on('disconnected', (info) => {
            void auditLogger.recordRiskEvent('BROKER_DISCONNECT', 'CRITICAL', 'Zebu market-data WebSocket disconnected', info);
            this.emit('status_change', this.getMarketStatus());
        });
        this.zebuWs.on('stale_change', (isStale) => {
            if (isStale) {
                void auditLogger.recordRiskEvent('STALE_FEED', 'WARNING', 'Market-data feed became stale; new entries blocked');
            }
            else {
                void auditLogger.log('INFO', 'MARKET', 'Market-data feed active');
            }
            this.emit('status_change', this.getMarketStatus());
        });
        this.zebuWs.on('tick', (tick) => {
            this.handleTick(tick);
        });
        this.candleBuilder.on('candle_update', (bar) => {
            this.emit('candle_update', bar);
        });
        this.candleBuilder.on('candle_closed', (bar) => {
            if (bar.seriesType === 'ACTUAL_SENSEX' || bar.seriesType === 'SYNTHETIC_SENSEX') {
                void this.persistMarketCandle(bar);
            }
            this.emit('candle_closed', bar);
        });
    }
    isWithinActualIndexWindow(ts) {
        const mins = getIstParts(ts).minutesSinceMidnight;
        return mins >= MARKET_OPEN_MIN && mins < MARKET_CLOSE_MIN;
    }
    async persistMarketCandle(bar) {
        if (!bar.isComplete || !this.isWithinActualIndexWindow(bar.minuteStart))
            return;
        try {
            const tradingDate = getIstDateString(bar.minuteStart);
            const tradingDay = await prisma.tradingDays.upsert({
                where: { tradingDate },
                create: { tradingDate },
                update: {},
                select: { id: true },
            });
            await prisma.marketCandles.upsert({
                where: {
                    seriesType_token_minuteStart: {
                        seriesType: bar.seriesType,
                        token: bar.token,
                        minuteStart: bar.minuteStart,
                    },
                },
                create: {
                    tradingDayId: tradingDay.id,
                    seriesType: bar.seriesType,
                    exchange: bar.exchange,
                    token: bar.token,
                    tradingSymbol: bar.tradingSymbol,
                    minuteStart: bar.minuteStart,
                    open: bar.open.toFixed(4),
                    high: bar.high.toFixed(4),
                    low: bar.low.toFixed(4),
                    close: bar.close.toFixed(4),
                    volume: BigInt(Math.max(0, Math.round(bar.volume ?? 0))),
                    isComplete: true,
                    source: bar.source,
                },
                update: {
                    open: bar.open.toFixed(4),
                    high: bar.high.toFixed(4),
                    low: bar.low.toFixed(4),
                    close: bar.close.toFixed(4),
                    volume: BigInt(Math.max(0, Math.round(bar.volume ?? 0))),
                    isComplete: true,
                    source: bar.source,
                },
            });
        }
        catch {
            // Non-fatal in unit tests or transient DB hiccups
        }
    }
    setParityPolicy(policy) {
        this.parityPolicy = policy;
    }
    setActivePositionToken(token) {
        this.activePositionTokens.clear();
        if (token)
            this.activePositionTokens.add(token);
    }
    addActivePositionToken(token) {
        this.activePositionTokens.add(token);
    }
    removeActivePositionToken(token) {
        this.activePositionTokens.delete(token);
    }
    async fetchLiveOptionQuote(exchange, token, contract) {
        const existing = this.optionQuotesByToken.get(token);
        if (existing && Date.now() - existing.timestamp.getTime() < 5000 && existing.ltp.gt(0)) {
            return existing;
        }
        const info = this.getMarketSessionInfo();
        if (!info)
            return existing ?? null;
        const { session, client } = info;
        try {
            const q = await client.getQuotes(session.clientId, exchange, token, session.sessionToken);
            if (q.stat === 'Ok' && q.lp && Number(q.lp) > 0) {
                const meta = contract ??
                    this.instrumentMaster.getCachedContracts().find((c) => c.exchange === exchange && c.token === token);
                const sample = {
                    exchange,
                    token,
                    tradingSymbol: q.tsym ?? meta?.tradingSymbol ?? token,
                    strike: meta?.strike ?? 0,
                    expiry: meta?.expiryDate ?? '',
                    optionType: meta?.optionType ?? 'CE',
                    ltp: new Decimal(q.lp),
                    timestamp: new Date(),
                };
                this.optionQuotesByToken.set(token, sample);
                return sample;
            }
        }
        catch {
            // fall back to cached sample if available
        }
        return existing ?? null;
    }
    getOptionQuoteByToken(token) {
        return this.optionQuotesByToken.get(token) ?? null;
    }
    getLatestParity() {
        return this.latestParity;
    }
    getMarketStatus() {
        const wsStatus = this.zebuWs.getStatus();
        return {
            connected: wsStatus.connected,
            stale: wsStatus.stale,
            lastMarketTickAt: wsStatus.lastMarketTickAt?.toISOString() ?? null,
            subscriptionCount: wsStatus.subscriptionCount,
            reconnectAttempts: wsStatus.reconnectAttempts,
            sensexTokenResolved: Boolean(this.instrumentMaster.getSensexIndex()),
            optionContractsLoaded: this.instrumentMaster.getCachedContracts().length,
        };
    }
    getLiveSensexSnapshot() {
        const idx = this.instrumentMaster.getSensexIndex();
        const wsStatus = this.zebuWs.getStatus();
        const t = this.sensexTick;
        let change = null;
        let changePct = null;
        if (t?.ltp && t.prevClose && new Decimal(t.prevClose).gt(0)) {
            const ltpDec = new Decimal(t.ltp);
            const prevDec = new Decimal(t.prevClose);
            const diff = ltpDec.minus(prevDec);
            change = diff.toFixed(2);
            changePct = diff.div(prevDec).mul(100).toFixed(2);
        }
        const synthLtp = this.latestParity?.valid && this.latestParity.syntheticSensex
            ? this.latestParity.syntheticSensex.toFixed(2)
            : null;
        const effectiveLtp = t?.ltp ?? synthLtp;
        const effectiveUpdatedAt = t?.receivedAt.toISOString() ??
            (this.latestParity?.ceTimestamp ? this.latestParity.ceTimestamp.toISOString() : null);
        return {
            available: Boolean((t && idx) || synthLtp),
            exchange: idx?.exchange ?? (synthLtp ? 'BFO' : null),
            token: idx?.token ?? null,
            tradingSymbol: idx?.tradingSymbol ?? (synthLtp ? 'SENSEX' : null),
            ltp: effectiveLtp,
            open: t?.open ?? null,
            high: t?.high ?? null,
            low: t?.low ?? null,
            prevClose: t?.prevClose ?? null,
            change,
            changePct,
            lastUpdatedAt: effectiveUpdatedAt,
            marketConnected: wsStatus.connected,
            feedStale: wsStatus.stale,
            syntheticSensex: synthLtp,
            syntheticParityStrike: this.latestParity?.strike ?? this.lockedParityStrike,
            syntheticParityExpiry: this.latestParity?.expiry ?? this.lockedParityExpiry,
            syntheticValid: Boolean(this.latestParity?.valid),
            syntheticReason: this.latestParity?.valid ? null : (this.latestParity?.reason ?? 'Awaiting synchronized CE/PE option quotes'),
        };
    }
    /**
     * Initializes live market data once Zebu session is authenticated:
     * 1. Connects WebSocket
     * 2. Discovers BSE SENSEX token via SearchScrip
     * 3. Fetches initial quote & intraday 1-min historical candles via TPSeries
     * 4. Refreshes BFO SENSEX weekly option chain & subscribes to ATM parity pair
     */
    async startLiveMarketData() {
        const info = this.getMarketSessionInfo();
        if (!info) {
            throw new Error('Cannot start live market data without an authenticated Zebu session.');
        }
        const { session, client } = info;
        this.zebuWs.connect({
            uid: session.clientId,
            actid: session.accountId,
            susertoken: session.sessionToken,
            authMode: session.authMode,
        });
        let spot = 0;
        // 1. Try BSE SENSEX index discovery if BSE cash segment is enabled on account
        try {
            const idx = await this.instrumentMaster.discoverSensexIndex(session.clientId, session.sessionToken);
            this.zebuWs.subscribe(idx.exchange, idx.token);
            const quote = await client.getQuotes(session.clientId, idx.exchange, idx.token, session.sessionToken);
            if (quote.stat === 'Ok' && quote.lp) {
                spot = Number(quote.lp);
                this.handleTick({
                    exchange: idx.exchange,
                    token: idx.token,
                    tradingSymbol: idx.tradingSymbol,
                    ltp: quote.lp,
                    open: quote.o,
                    high: quote.h,
                    low: quote.l,
                    prevClose: quote.c,
                    volume: quote.v ? Number(quote.v) : undefined,
                    exchangeTimestamp: new Date(),
                    receivedAt: new Date(),
                });
            }
            await this.backfillRecentActualSensexCandles(session.clientId, session.sessionToken, idx.exchange, idx.token, idx.tradingSymbol);
        }
        catch (bseErr) {
            await auditLogger.log('WARNING', 'MARKET', `BSE cash segment unavailable on account (${bseErr instanceof Error ? bseErr.message : String(bseErr)}); using BFO derivatives for SENSEX parity & execution.`);
        }
        // 2. If BSE cash spot was unavailable, derive spot from BFO SENSEX futures or public BSE SENSEX feed
        if (spot <= 0) {
            try {
                const bfoSearch = await client.searchScrip(session.clientId, 'BFO', 'SENSEX', session.sessionToken);
                const fut = bfoSearch.values?.find((v) => v.exch === 'BFO' &&
                    v.tsym.toUpperCase().startsWith('SENSEX') &&
                    !v.tsym.toUpperCase().startsWith('SENSEX50') &&
                    (v.optt === 'XX' || !v.optt || v.tsym.includes('FUT')));
                if (fut) {
                    const futQuote = await client.getQuotes(session.clientId, 'BFO', fut.token, session.sessionToken);
                    if (futQuote.stat === 'Ok' && futQuote.lp && Number(futQuote.lp) > 0) {
                        spot = Number(futQuote.lp);
                    }
                }
            }
            catch {
                // fallback below
            }
        }
        if (spot <= 0) {
            try {
                const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/%5EBSESN?interval=1m&range=1d', {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                });
                if (res.ok) {
                    const json = (await res.json());
                    const price = json.chart?.result?.[0]?.meta?.regularMarketPrice;
                    if (price && price > 0)
                        spot = price;
                }
            }
            catch {
                // ignore
            }
        }
        // 3. Load BFO weekly SENSEX option chain & subscribe to ATM parity CE/PE pair
        if (spot > 0) {
            const todayIst = getIstDateString();
            const chain = await this.instrumentMaster.refreshSensexOptionChain(session.clientId, session.sessionToken, spot);
            // Prefer today's already-locked 09:15 parity strike/expiry from DB if FIXED_0915_ATM is active
            let targetExpiry = chain.nearestExpiry;
            let targetStrike = calculateSensexAtmStrike(spot);
            try {
                const td = await prisma.tradingDays.findUnique({ where: { tradingDate: todayIst } });
                if (this.parityPolicy === 'FIXED_0915_ATM' && td?.parityStrike && td?.parityExpiry) {
                    targetStrike = td.parityStrike;
                    targetExpiry = td.parityExpiry;
                }
            }
            catch {
                // fallback cleanly to live spot ATM
            }
            if (targetExpiry) {
                this.lockedParityExpiry = targetExpiry;
                if (this.parityPolicy === 'FIXED_0915_ATM') {
                    this.lockedParityStrike = targetStrike;
                }
                const { ce, pe } = this.subscribeParityPair(targetStrike, targetExpiry);
                // Immediately seed CE & PE quotes via GetQuotes so synthetic parity computes right away
                if (ce)
                    await this.fetchLiveOptionQuote(ce.exchange, ce.token, ce);
                if (pe)
                    await this.fetchLiveOptionQuote(pe.exchange, pe.token, pe);
                if (ce && pe) {
                    await this.backfillTodaySyntheticCandles(session.clientId, session.sessionToken, targetStrike, targetExpiry, ce, pe);
                    this.evaluateSyntheticParity(targetStrike, targetExpiry, new Date());
                }
            }
        }
    }
    async backfillTodaySensexCandles(uid, jKey, exchange, token, tradingSymbol) {
        await this.backfillRecentActualSensexCandles(uid, jKey, exchange, token, tradingSymbol, 1);
    }
    /**
     * Backfills recent trading days (default 15 calendar days -> ~10 trading days) of 1-minute BSE|1
     * candlesticks from Zebu TPSeries into PostgreSQL MarketCandles and CandleBuilder so the
     * Actual SENSEX chart is continuous across all days with zero gaps.
     */
    async backfillRecentActualSensexCandles(uid, jKey, exchange, token, tradingSymbol, daysBack = 15) {
        const today = getIstDateString();
        const closeTodayUtc = istToUtcDate(today, '15:30', 0);
        const nowMs = Date.now();
        const endUtc = new Date(Math.min(nowMs, Math.max(nowMs, closeTodayUtc.getTime())));
        const startSec = Math.floor((endUtc.getTime() - daysBack * 24 * 60 * 60 * 1000) / 1000);
        const endSec = Math.floor(endUtc.getTime() / 1000);
        const bars = await this.brokerClient.getTPSeries(uid, exchange, token, startSec, endSec, '1', jKey);
        const parsed = bars
            .filter((b) => b.ssboe && b.into && b.inth && b.intl && b.intc && Number(b.into) > 0)
            .map((b) => ({
            seriesType: 'ACTUAL_SENSEX',
            exchange,
            token,
            tradingSymbol,
            minuteStart: floorToMinute(new Date(Number(b.ssboe) * 1000)),
            open: new Decimal(b.into),
            high: new Decimal(b.inth),
            low: new Decimal(b.intl),
            close: new Decimal(b.intc),
            volume: b.intv ? Number(b.intv) : 0,
            isComplete: true,
            source: 'HISTORICAL_TPSERIES',
        }))
            .filter((b) => this.isWithinActualIndexWindow(b.minuteStart))
            .sort((a, b) => a.minuteStart.getTime() - b.minuteStart.getTime());
        if (parsed.length === 0)
            return;
        const nowMinute = floorToMinute(new Date());
        const completedBars = parsed.filter((b) => b.minuteStart.getTime() < nowMinute.getTime());
        await this.persistCandleBarsBatch(completedBars);
        // Load full persisted multi-day history + latest forming candle into memory
        const mergedMultiDay = await this.loadAllPersistedCandlesFromDb('ACTUAL_SENSEX');
        const finalList = mergedMultiDay.length >= parsed.length ? mergedMultiDay : parsed;
        const forming = parsed.find((b) => b.minuteStart.getTime() === nowMinute.getTime());
        this.candleBuilder.loadHistoricalCandles('ACTUAL_SENSEX', forming ? [...finalList, forming] : finalList, nowMinute);
        await auditLogger.log('INFO', 'MARKET', `Loaded & persisted ${finalList.length} continuous multi-day 1-min BSE|1 SENSEX candles from Zebu TPSeries`);
    }
    async persistCandleBarsBatch(bars) {
        if (bars.length === 0)
            return;
        try {
            const dates = Array.from(new Set(bars.map((b) => getIstDateString(b.minuteStart))));
            const tradingDayIdByDate = new Map();
            for (const d of dates) {
                const td = await prisma.tradingDays.upsert({
                    where: { tradingDate: d },
                    create: { tradingDate: d },
                    update: {},
                    select: { id: true },
                });
                tradingDayIdByDate.set(d, td.id);
            }
            const rowsToInsert = bars
                .map((b) => {
                const tdId = tradingDayIdByDate.get(getIstDateString(b.minuteStart));
                if (!tdId)
                    return null;
                return {
                    tradingDayId: tdId,
                    seriesType: b.seriesType,
                    exchange: b.exchange,
                    token: b.token,
                    tradingSymbol: b.tradingSymbol,
                    minuteStart: b.minuteStart,
                    open: b.open.toFixed(4),
                    high: b.high.toFixed(4),
                    low: b.low.toFixed(4),
                    close: b.close.toFixed(4),
                    volume: BigInt(Math.max(0, Math.round(b.volume ?? 0))),
                    isComplete: true,
                    source: b.source,
                };
            })
                .filter((r) => r !== null);
            if (rowsToInsert.length > 0) {
                await prisma.marketCandles.createMany({
                    data: rowsToInsert,
                    skipDuplicates: true,
                });
            }
        }
        catch {
            // Non-fatal in unit tests without DB
        }
    }
    async loadAllPersistedCandlesFromDb(seriesType) {
        try {
            const dbRows = await prisma.marketCandles.findMany({
                where: { seriesType },
                orderBy: { minuteStart: 'asc' },
                take: 15_000,
            });
            return dbRows
                .map((r) => ({
                seriesType,
                exchange: r.exchange,
                token: r.token,
                tradingSymbol: r.tradingSymbol,
                minuteStart: r.minuteStart,
                open: new Decimal(r.open.toString()),
                high: new Decimal(r.high.toString()),
                low: new Decimal(r.low.toString()),
                close: new Decimal(r.close.toString()),
                volume: Number(r.volume),
                isComplete: r.isComplete,
                source: (r.source === 'LIVE_WS' ? 'LIVE_WS' : 'HISTORICAL_TPSERIES'),
            }))
                .filter((b) => this.isWithinActualIndexWindow(b.minuteStart));
        }
        catch {
            return [];
        }
    }
    /**
     * Backfills recent trading days (default 15 calendar days) of 1-minute Synthetic Parity
     * (`CE - PE + Strike`) candles from Zebu CE/PE TPSeries and merges with all persisted days in
     * PostgreSQL MarketCandles so the Synthetic Parity chart is continuous across all days with zero gaps.
     */
    async backfillTodaySyntheticCandles(uid, jKey, strike, expiry, ce, pe, daysBack = 15) {
        const today = getIstDateString();
        const closeUtc = istToUtcDate(today, '15:30', 0);
        const nowMs = Date.now();
        const endUtc = new Date(Math.min(nowMs, Math.max(nowMs, closeUtc.getTime())));
        const stSec = Math.floor((endUtc.getTime() - daysBack * 24 * 60 * 60 * 1000) / 1000);
        const etSec = Math.floor(endUtc.getTime() / 1000);
        const byMinute = new Map();
        // 1. Load all previously persisted multi-day SYNTHETIC_SENSEX bars first (live bars always take priority)
        const priorDbBars = await this.loadAllPersistedCandlesFromDb('SYNTHETIC_SENSEX');
        for (const bar of priorDbBars) {
            byMinute.set(floorToMinute(bar.minuteStart).getTime(), bar);
        }
        // 2. Backfill any missing minutes across recent days from Zebu CE/PE TPSeries
        const nowMinute = floorToMinute(new Date());
        const newlyBackfilled = [];
        if (etSec > stSec) {
            const [ceBars, peBars] = await Promise.all([
                this.brokerClient.getTPSeries(uid, ce.exchange, ce.token, stSec, etSec, '1', jKey),
                this.brokerClient.getTPSeries(uid, pe.exchange, pe.token, stSec, etSec, '1', jKey),
            ]);
            const peByMinute = new Map();
            for (const b of peBars) {
                if (!b.ssboe || !b.into || !b.inth || !b.intl || !b.intc)
                    continue;
                const minuteMs = floorToMinute(new Date(Number(b.ssboe) * 1000)).getTime();
                peByMinute.set(minuteMs, {
                    open: new Decimal(b.into),
                    high: new Decimal(b.inth),
                    low: new Decimal(b.intl),
                    close: new Decimal(b.intc),
                });
            }
            const synthToken = `SYNTH_${strike}_${expiry}`;
            const synthSymbol = `SENSEX_SYNTH_${strike}`;
            for (const b of ceBars) {
                if (!b.ssboe || !b.into || !b.inth || !b.intl || !b.intc)
                    continue;
                const minuteStart = floorToMinute(new Date(Number(b.ssboe) * 1000));
                if (!this.isWithinActualIndexWindow(minuteStart))
                    continue;
                if (byMinute.has(minuteStart.getTime()))
                    continue; // Keep already-persisted bar intact
                const peBar = peByMinute.get(minuteStart.getTime());
                if (!peBar)
                    continue;
                const o = new Decimal(b.into).minus(peBar.open).plus(strike);
                const c = new Decimal(b.intc).minus(peBar.close).plus(strike);
                const p1 = new Decimal(b.inth).minus(peBar.high).plus(strike);
                const p2 = new Decimal(b.intl).minus(peBar.low).plus(strike);
                const newBar = {
                    seriesType: 'SYNTHETIC_SENSEX',
                    exchange: 'BFO',
                    token: synthToken,
                    tradingSymbol: synthSymbol,
                    minuteStart,
                    open: o,
                    high: Decimal.max(o, c, p1, p2),
                    low: Decimal.min(o, c, p1, p2),
                    close: c,
                    volume: 0,
                    isComplete: minuteStart.getTime() < nowMinute.getTime(),
                    source: 'HISTORICAL_TPSERIES',
                };
                byMinute.set(minuteStart.getTime(), newBar);
                if (minuteStart.getTime() < nowMinute.getTime()) {
                    newlyBackfilled.push(newBar);
                }
            }
        }
        await this.persistCandleBarsBatch(newlyBackfilled);
        const merged = Array.from(byMinute.values()).sort((a, b) => a.minuteStart.getTime() - b.minuteStart.getTime());
        if (merged.length > 0) {
            this.candleBuilder.loadHistoricalCandles('SYNTHETIC_SENSEX', merged, nowMinute);
            await auditLogger.log('INFO', 'MARKET', `Loaded & persisted ${merged.length} continuous multi-day Synthetic Parity candles (${strike}, ${today})`);
        }
    }
    /**
     * Returns continuous multi-day 1-min candles (`ACTUAL_SENSEX` or `SYNTHETIC_SENSEX`) within 09:15-15:30 IST
     * from memory, falling back cleanly to PostgreSQL `MarketCandles` or Zebu `TPSeries` backfill.
     */
    async getOrLoadCandles(seriesType) {
        let memCandles = this.candleBuilder
            .getCandles(seriesType)
            .filter((c) => this.isWithinActualIndexWindow(c.minuteStart));
        if (memCandles.length > 0) {
            return memCandles;
        }
        const hydrated = await this.loadAllPersistedCandlesFromDb(seriesType);
        if (hydrated.length > 0) {
            this.candleBuilder.loadHistoricalCandles(seriesType, hydrated, floorToMinute(new Date()));
            memCandles = this.candleBuilder.getCandles(seriesType);
        }
        if (memCandles.length === 0 && seriesType === 'ACTUAL_SENSEX') {
            const info = this.getMarketSessionInfo();
            if (info) {
                const { session } = info;
                try {
                    const idx = this.instrumentMaster.getSensexIndex() ??
                        (await this.instrumentMaster.discoverSensexIndex(session.clientId, session.sessionToken));
                    this.zebuWs.subscribe(idx.exchange, idx.token);
                    await this.backfillRecentActualSensexCandles(session.clientId, session.sessionToken, idx.exchange, idx.token, idx.tradingSymbol);
                    memCandles = this.candleBuilder.getCandles('ACTUAL_SENSEX');
                }
                catch {
                    // Zebu session unavailable or off-hours
                }
            }
        }
        return memCandles;
    }
    /**
     * Fetches the TRUE 09:15:00 IST market-open synthetic SENSEX reference from historical 1-minute candles
     * (Zebu TPSeries for 09:15 ATM CE & PE), regardless of what time the user logs in.
     * NEVER uses the current login-time live LTP after 09:15:10 IST.
     */
    async fetchOfficial0915OpeningReference(today) {
        const info = this.getMarketSessionInfo();
        if (!info)
            return null;
        const { session, client } = info;
        const open0915Sec = Math.floor(istToUtcDate(today, '09:15', 0).getTime() / 1000);
        const windowEndSec = open0915Sec + 180; // 09:15..09:18 window to ensure 09:15 bar is returned
        // 1. Determine actual SENSEX 09:15 open (to pick the exact 09:15 ATM strike even on late login)
        let actual0915Open = null;
        const idx = this.instrumentMaster.getSensexIndex();
        if (idx) {
            try {
                const idxBars = await client.getTPSeries(session.clientId, idx.exchange, idx.token, open0915Sec, windowEndSec, '1', session.sessionToken);
                const bar0915 = idxBars
                    .filter((b) => b.ssboe && b.into && Number(b.ssboe) >= open0915Sec && Number(b.ssboe) < open0915Sec + 60)
                    .sort((a, b) => Number(a.ssboe) - Number(b.ssboe))[0];
                if (bar0915?.into && Number(bar0915.into) > 0) {
                    actual0915Open = new Decimal(bar0915.into);
                }
            }
            catch {
                // fallback below
            }
        }
        if (!actual0915Open) {
            try {
                const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/%5EBSESN?interval=1m&range=1d', {
                    headers: { 'User-Agent': 'Mozilla/5.0' },
                });
                if (res.ok) {
                    const json = (await res.json());
                    const result = json.chart?.result?.[0];
                    const timestamps = result?.timestamp ?? [];
                    const opens = result?.indicators?.quote?.[0]?.open ?? [];
                    for (let i = 0; i < timestamps.length; i++) {
                        const ts = timestamps[i];
                        const op = opens[i];
                        if (ts >= open0915Sec && ts < open0915Sec + 60 && op && op > 0) {
                            actual0915Open = new Decimal(op);
                            break;
                        }
                    }
                }
            }
            catch {
                // ignore
            }
        }
        const expiry = this.lockedParityExpiry;
        if (!expiry)
            return null;
        // Determine exact 09:15 ATM strike
        const atm0915Strike = actual0915Open
            ? calculateSensexAtmStrike(actual0915Open)
            : this.lockedParityStrike;
        if (!atm0915Strike)
            return null;
        // Ensure contracts for the 09:15 ATM strike exist in cache (refresh if late login moved spot far away)
        let contracts = this.instrumentMaster.getCachedContracts();
        let ce = contracts.find((c) => c.strike === atm0915Strike && c.expiryDate === expiry && c.optionType === 'CE') ?? null;
        let pe = contracts.find((c) => c.strike === atm0915Strike && c.expiryDate === expiry && c.optionType === 'PE') ?? null;
        if ((!ce || !pe) && actual0915Open) {
            await this.instrumentMaster.refreshSensexOptionChain(session.clientId, session.sessionToken, actual0915Open.toNumber());
            contracts = this.instrumentMaster.getCachedContracts();
            ce = contracts.find((c) => c.strike === atm0915Strike && c.expiryDate === expiry && c.optionType === 'CE') ?? null;
            pe = contracts.find((c) => c.strike === atm0915Strike && c.expiryDate === expiry && c.optionType === 'PE') ?? null;
        }
        if (ce && pe) {
            try {
                const [ceBars, peBars] = await Promise.all([
                    client.getTPSeries(session.clientId, ce.exchange, ce.token, open0915Sec, windowEndSec, '1', session.sessionToken),
                    client.getTPSeries(session.clientId, pe.exchange, pe.token, open0915Sec, windowEndSec, '1', session.sessionToken),
                ]);
                const ce0915 = ceBars
                    .filter((b) => b.ssboe && b.into && Number(b.ssboe) >= open0915Sec && Number(b.ssboe) < open0915Sec + 60)
                    .sort((a, b) => Number(a.ssboe) - Number(b.ssboe))[0];
                const pe0915 = peBars
                    .filter((b) => b.ssboe && b.into && Number(b.ssboe) >= open0915Sec && Number(b.ssboe) < open0915Sec + 60)
                    .sort((a, b) => Number(a.ssboe) - Number(b.ssboe))[0];
                if (ce0915?.into && pe0915?.into && Number(ce0915.into) > 0 && Number(pe0915.into) > 0) {
                    const dayOpenSynthetic = new Decimal(ce0915.into).minus(new Decimal(pe0915.into)).plus(atm0915Strike);
                    // Lock parity pair to the true 09:15 ATM strike
                    this.lockedParityStrike = atm0915Strike;
                    this.subscribeParityPair(atm0915Strike, expiry);
                    return {
                        dayOpenSynthetic,
                        dayOpenActualIndex: actual0915Open,
                        strike: atm0915Strike,
                        expiry,
                        source: 'TPSERIES_0915_PARITY',
                    };
                }
            }
            catch (err) {
                await auditLogger.log('WARNING', 'MARKET', `Failed to fetch 09:15 TPSeries for ${ce.tradingSymbol}/${pe.tradingSymbol}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return null;
    }
    subscribeParityPair(strike, expiry) {
        const contracts = this.instrumentMaster.getCachedContracts();
        const ce = contracts.find((c) => c.strike === strike && c.expiryDate === expiry && c.optionType === 'CE') ?? null;
        const pe = contracts.find((c) => c.strike === strike && c.expiryDate === expiry && c.optionType === 'PE') ?? null;
        if (ce)
            this.zebuWs.subscribe(ce.exchange, ce.token);
        if (pe)
            this.zebuWs.subscribe(pe.exchange, pe.token);
        if (this.parityPolicy === 'FIXED_0915_ATM' && this.lockedParityStrike === null) {
            this.lockedParityStrike = strike;
            this.lockedParityExpiry = expiry;
        }
        return { ce, pe };
    }
    subscribeOptionContract(contract) {
        this.zebuWs.subscribe(contract.exchange, contract.token);
    }
    /**
     * Processes incoming ticks for SENSEX index and BFO option contracts.
     * Updates actual SENSEX candles, synthetic parity candles, and emits option ticks
     * for active position stop-loss / breakeven monitoring.
     */
    handleTick(tick) {
        const idx = this.instrumentMaster.getSensexIndex();
        if (idx && tick.exchange === idx.exchange && tick.token === idx.token) {
            this.sensexTick = tick;
            const price = new Decimal(tick.ltp);
            // Only build/emit 1-minute index candles during 09:15-15:30 IST (ignore off-hours snapshot ticks)
            if (this.isWithinActualIndexWindow(tick.exchangeTimestamp)) {
                this.candleBuilder.ingestPrice({
                    seriesType: 'ACTUAL_SENSEX',
                    exchange: tick.exchange,
                    token: tick.token,
                    tradingSymbol: idx.tradingSymbol,
                    price,
                    timestamp: tick.exchangeTimestamp,
                    volume: tick.volume,
                });
            }
            // If dynamic parity policy is active, subscribe to current ATM strike
            if (this.parityPolicy === 'DYNAMIC_ATM_PER_MINUTE' && this.lockedParityExpiry) {
                const dynamicAtm = calculateSensexAtmStrike(price);
                if (dynamicAtm !== this.lockedParityStrike) {
                    this.lockedParityStrike = dynamicAtm;
                    this.subscribeParityPair(dynamicAtm, this.lockedParityExpiry);
                }
            }
            this.emit('sensex_tick', this.getLiveSensexSnapshot());
            return;
        }
        // Check if tick matches a known BFO option contract
        const contract = this.instrumentMaster
            .getCachedContracts()
            .find((c) => c.exchange === tick.exchange && c.token === tick.token);
        if (contract) {
            const sample = {
                exchange: contract.exchange,
                token: contract.token,
                tradingSymbol: contract.tradingSymbol,
                strike: contract.strike,
                expiry: contract.expiryDate,
                optionType: contract.optionType,
                ltp: new Decimal(tick.ltp),
                timestamp: tick.exchangeTimestamp,
            };
            this.optionQuotesByToken.set(contract.token, sample);
            // Emit option tick for live position SL/BE monitoring (supports single & multi-strike positions)
            if (this.activePositionTokens.has(contract.token)) {
                this.emit('position_option_tick', sample);
            }
            // Recompute synthetic parity if this contract matches the active parity strike/expiry
            if (this.lockedParityStrike !== null &&
                this.lockedParityExpiry !== null &&
                contract.strike === this.lockedParityStrike &&
                contract.expiryDate === this.lockedParityExpiry) {
                this.evaluateSyntheticParity(this.lockedParityStrike, this.lockedParityExpiry, tick.receivedAt);
            }
        }
    }
    evaluateSyntheticParity(strike, expiry, now = new Date()) {
        const contracts = this.instrumentMaster.getCachedContracts();
        const ceContract = contracts.find((c) => c.strike === strike && c.expiryDate === expiry && c.optionType === 'CE');
        const peContract = contracts.find((c) => c.strike === strike && c.expiryDate === expiry && c.optionType === 'PE');
        const ceQuote = ceContract ? this.optionQuotesByToken.get(ceContract.token) : null;
        const peQuote = peContract ? this.optionQuotesByToken.get(peContract.token) : null;
        const parity = computeSyntheticSensex({
            ceQuote,
            peQuote,
            policyUsed: this.parityPolicy,
            now,
        });
        this.latestParity = parity;
        if (parity.valid && parity.syntheticSensex && parity.ceTimestamp && parity.peTimestamp) {
            const ts = new Date(Math.max(parity.ceTimestamp.getTime(), parity.peTimestamp.getTime()));
            if (this.isWithinActualIndexWindow(ts)) {
                this.candleBuilder.ingestPrice({
                    seriesType: 'SYNTHETIC_SENSEX',
                    exchange: 'BFO',
                    token: `SYNTH_${strike}_${expiry}`,
                    tradingSymbol: `SENSEX_SYNTH_${strike}`,
                    price: parity.syntheticSensex,
                    timestamp: ts,
                });
            }
            this.emit('synthetic_parity', parity);
            // Push live SENSEX update immediately to browser (<150ms) on every BFO parity tick
            const nowMs = Date.now();
            if (nowMs - this.lastSyntheticSensexEmitMs >= 100) {
                this.lastSyntheticSensexEmitMs = nowMs;
                this.emit('sensex_tick', this.getLiveSensexSnapshot());
            }
        }
        return parity;
    }
    async persistSyntheticSnapshot(tradingDayId, parity) {
        if (!parity.valid || !parity.syntheticSensex || !parity.ceLtp || !parity.peLtp || !parity.strike || !parity.expiry) {
            return;
        }
        const contracts = this.instrumentMaster.getCachedContracts();
        const ce = contracts.find((c) => c.strike === parity.strike && c.expiryDate === parity.expiry && c.optionType === 'CE');
        const pe = contracts.find((c) => c.strike === parity.strike && c.expiryDate === parity.expiry && c.optionType === 'PE');
        if (!ce || !pe || !parity.ceTimestamp || !parity.peTimestamp)
            return;
        try {
            await prisma.syntheticIndexSnapshots.create({
                data: {
                    tradingDayId,
                    minuteTimestamp: new Date(),
                    strike: parity.strike,
                    expiry: parity.expiry,
                    ceToken: ce.token,
                    peToken: pe.token,
                    ceLtp: parity.ceLtp.toFixed(4),
                    peLtp: parity.peLtp.toFixed(4),
                    ceTimestamp: parity.ceTimestamp,
                    peTimestamp: parity.peTimestamp,
                    skewMs: parity.skewMs ?? 0,
                    syntheticValue: parity.syntheticSensex.toFixed(4),
                    actualSensexLtp: this.sensexTick?.ltp ? new Decimal(this.sensexTick.ltp).toFixed(4) : null,
                    policyUsed: parity.policyUsed,
                },
            });
        }
        catch {
            // non-fatal audit write
        }
    }
}
//# sourceMappingURL=marketDataService.js.map