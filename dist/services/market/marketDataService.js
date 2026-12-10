import { EventEmitter } from 'events';
import { prisma } from '../../db/prisma.js';
import { calculateSensexAtmStrike, Decimal } from '../../utils/decimal.js';
import { getIstDateString, istToUtcDate } from '../../utils/time.js';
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
    activePositionToken = null;
    constructor(brokerClient, zebuAccount, zebuWs, instrumentMaster) {
        super();
        this.brokerClient = brokerClient;
        this.zebuAccount = zebuAccount;
        this.zebuWs = zebuWs;
        this.instrumentMaster = instrumentMaster;
        this.wireWebSocketEvents();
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
            this.emit('candle_closed', bar);
        });
    }
    setParityPolicy(policy) {
        this.parityPolicy = policy;
    }
    setActivePositionToken(token) {
        this.activePositionToken = token;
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
        return {
            available: Boolean(t && idx),
            exchange: idx?.exchange ?? null,
            token: idx?.token ?? null,
            tradingSymbol: idx?.tradingSymbol ?? null,
            ltp: t?.ltp ?? null,
            open: t?.open ?? null,
            high: t?.high ?? null,
            low: t?.low ?? null,
            prevClose: t?.prevClose ?? null,
            change,
            changePct,
            lastUpdatedAt: t?.receivedAt.toISOString() ?? null,
            marketConnected: wsStatus.connected,
            feedStale: wsStatus.stale,
            syntheticSensex: this.latestParity?.valid && this.latestParity.syntheticSensex ? this.latestParity.syntheticSensex.toFixed(2) : null,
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
        const session = this.zebuAccount.getActiveSession();
        if (!session) {
            throw new Error('Cannot start live market data without an authenticated Zebu session.');
        }
        this.zebuWs.connect({
            uid: session.clientId,
            actid: session.accountId,
            susertoken: session.sessionToken,
        });
        const idx = await this.instrumentMaster.discoverSensexIndex(session.clientId, session.sessionToken);
        this.zebuWs.subscribe(idx.exchange, idx.token);
        // Fetch initial SENSEX quote
        const quote = await this.brokerClient.getQuotes(session.clientId, idx.exchange, idx.token, session.sessionToken);
        let spot = 0;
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
        // Backfill today's 1-minute actual SENSEX candles from 09:15 IST via TPSeries
        await this.backfillTodaySensexCandles(session.clientId, session.sessionToken, idx.exchange, idx.token, idx.tradingSymbol);
        // Load BFO weekly option chain if spot is known
        if (spot > 0) {
            const chain = await this.instrumentMaster.refreshSensexOptionChain(session.clientId, session.sessionToken, spot);
            if (chain.nearestExpiry) {
                this.lockedParityExpiry = chain.nearestExpiry;
                const atmStrike = calculateSensexAtmStrike(spot);
                this.subscribeParityPair(atmStrike, chain.nearestExpiry);
            }
        }
    }
    async backfillTodaySensexCandles(uid, jKey, exchange, token, tradingSymbol) {
        const today = getIstDateString();
        const startUtc = istToUtcDate(today, '09:15', 0);
        const endUtc = new Date();
        if (endUtc.getTime() <= startUtc.getTime())
            return;
        const bars = await this.brokerClient.getTPSeries(uid, exchange, token, Math.floor(startUtc.getTime() / 1000), Math.floor(endUtc.getTime() / 1000), '1', jKey);
        const parsed = bars
            .filter((b) => b.ssboe && b.into && b.inth && b.intl && b.intc)
            .map((b) => ({
            seriesType: 'ACTUAL_SENSEX',
            exchange,
            token,
            tradingSymbol,
            minuteStart: new Date(Number(b.ssboe) * 1000),
            open: new Decimal(b.into),
            high: new Decimal(b.inth),
            low: new Decimal(b.intl),
            close: new Decimal(b.intc),
            volume: b.intv ? Number(b.intv) : 0,
            isComplete: true,
            source: 'HISTORICAL_TPSERIES',
        }));
        if (parsed.length > 0) {
            this.candleBuilder.loadHistoricalCandles('ACTUAL_SENSEX', parsed);
            await auditLogger.log('INFO', 'MARKET', `Loaded ${parsed.length} historical 1-min SENSEX candles from Zebu TPSeries`);
        }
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
            this.candleBuilder.ingestPrice({
                seriesType: 'ACTUAL_SENSEX',
                exchange: tick.exchange,
                token: tick.token,
                tradingSymbol: idx.tradingSymbol,
                price,
                timestamp: tick.exchangeTimestamp,
                volume: tick.volume,
            });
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
            // Emit option tick for live position SL/BE monitoring
            if (this.activePositionToken === contract.token) {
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
            this.candleBuilder.ingestPrice({
                seriesType: 'SYNTHETIC_SENSEX',
                exchange: 'BFO',
                token: `SYNTH_${strike}_${expiry}`,
                tradingSymbol: `SENSEX_SYNTH_${strike}`,
                price: parity.syntheticSensex,
                timestamp: ts,
            });
            this.emit('synthetic_parity', parity);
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