import { EventEmitter } from 'events';
import { env } from '../../config/env.js';
import { prisma } from '../../db/prisma.js';
import { Decimal, roundToTickSize } from '../../utils/decimal.js';
import { formatIstIso, getIstDateString, getIstParts, isAfterSignalWindow, isAtOrAfterFinalExitTime, isBeforeMarketOpen, isExchangeTradingDay, isWeekendIst, MARKET_OPEN_MIN, systemClock, } from '../../utils/time.js';
import { auditLogger } from '../audit/auditLogger.js';
import { ExecutionLock } from '../execution/executionLock.js';
import { evaluateEntryRisk } from '../execution/riskManager.js';
import { selectNearestEligibleWeeklyExpiry, validateOptionContract } from '../market/instrumentMaster.js';
import { calculateMultiStrikeAllocation, DEFAULT_BFO_SENSEX_FREEZE_QTY, isAllowedStrikeCount, selectMultiStrikeContracts, splitByFreezeQuantity, } from '../multistrike/multiStrikeEngine.js';
import { computeTriggerLevels, evaluateCompletedCandleSignal } from './signalEvaluator.js';
import { computeInitialStopLossState, evaluateOptionPremiumTick } from './stopLossEngine.js';
/**
 * Authoritative Backend SENSEX Momentum Strategy Engine.
 * Runs continuously in Node.js independently of any open browser tab.
 */
export class SensexStrategyEngine extends EventEmitter {
    zebuAccount;
    marketData;
    orderEngine;
    reconciliation;
    capitalService;
    calendarService;
    clock;
    multiStrikeService;
    lock = new ExecutionLock();
    accountLocks = new Map();
    loopTimer = null;
    reconcileTimer = null;
    lastEvaluatedCandleMs = null;
    exitingPositionIds = new Set();
    promotingBreakevenIds = new Set();
    exitRetryCount = 0;
    maxExitRetries = 5;
    startedAt = Date.now();
    lastWsReconnectAttemptMs = 0;
    lastPositionPollMs = 0;
    lastSessionKeepaliveMs = 0;
    lastPositionEmitMs = 0;
    lastOpenRefFetchMs = 0;
    lastFastEntryReconMs = 0;
    entryInProgress = false;
    tickInFlight = false;
    lastAutoLoginSlotKey = null;
    autoLoginPendingForDate = null;
    autoLoginInFlight = false;
    autoLoginPendingBySlot = new Map();
    lastAutoLoginSlotKeyBySlot = new Map();
    autoLoginInFlightBySlot = new Set();
    lastMarginRefreshSlotKey = null;
    lastMarketOpenSyncDate = null;
    constructor(zebuAccount, marketData, orderEngine, reconciliation, capitalService, calendarService, clock = systemClock, multiStrikeService) {
        super();
        this.zebuAccount = zebuAccount;
        this.marketData = marketData;
        this.orderEngine = orderEngine;
        this.reconciliation = reconciliation;
        this.capitalService = capitalService;
        this.calendarService = calendarService;
        this.clock = clock;
        this.multiStrikeService = multiStrikeService;
        this.wireMarketEvents();
        this.reconciliation.setOnPositionSynced(async (synced) => {
            if (this.entryInProgress ||
                this.exitingPositionIds.size > 0 ||
                this.exitingPositionIds.has(synced.positionId) ||
                this.promotingBreakevenIds.has(synced.positionId)) {
                return;
            }
            const ist = getIstParts(this.clock.now());
            if (ist.minutesSinceMidnight >= 15 * 60 + 15) {
                return;
            }
            this.marketData.addActivePositionToken(synced.token);
            this.marketData.zebuWs.subscribe(synced.exchange, synced.token);
            const cfg = await prisma.strategyConfigurations.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } });
            const cached = this.marketData.instrumentMaster
                .getCachedContracts()
                .find((c) => c.token === synced.token && c.exchange === synced.exchange);
            const posRow = await prisma.positions.findUnique({ where: { id: synced.positionId } });
            if (!this.isManualSlOverrideActive(posRow?.tradingDate)) {
                await this.orderEngine.ensureBrokerStopLossCoverage({
                    accountSlot: synced.accountSlot ?? posRow?.accountSlot ?? 1,
                    tradingMode: synced.tradingMode,
                    tradingDayId: posRow?.tradingDayId,
                    tradingDate: posRow?.tradingDate,
                    positionId: synced.positionId,
                    contract: {
                        underlying: 'SENSEX',
                        exchange: synced.exchange,
                        token: synced.token,
                        tradingSymbol: synced.tradingSymbol,
                        optionType: synced.optionType,
                        strike: synced.strike,
                        expiryDate: synced.expiry,
                        isWeekly: true,
                        lotSize: synced.lotSize,
                        freezeQty: cached?.freezeQty ?? DEFAULT_BFO_SENSEX_FREEZE_QTY,
                        tickSize: cached?.tickSize ?? new Decimal('0.05'),
                        isEnabled: true,
                        verifiedAt: new Date(),
                    },
                    targetQuantity: synced.openQuantity,
                    stopLossTriggerPrice: synced.activeStopLoss,
                    breakevenActivated: synced.breakevenActivated,
                    productType: cfg?.productType ?? 'M',
                });
            }
            await this.emitStateSnapshot();
        });
        // ATM-Leader Multi-Strike Rule: when MYNT exchange-side SL-LMT closes a leg on BSE,
        // close that leg in DB, and ONLY if it was actually closed by an SL-LMT order (not a manual profit exit on MYNT)
        // AND it was the ATM strike, immediately exit remaining sibling legs IN THAT ACCOUNT ONLY.
        this.reconciliation.setOnPositionClosedByBrokerSl(async (info) => {
            const closedPos = await prisma.positions.findUnique({ where: { id: info.positionId } });
            const accountSlot = info.accountSlot ?? closedPos?.accountSlot ?? 1;
            const wasAtm = closedPos ? await this.isAtmPosition(closedPos) : false;
            await this.closePosition(info.positionId, info.exitReason, info.brokerSellAvgPrice ?? undefined);
            if (wasAtm && info.triggeredByBrokerSlOrder !== false && !this.isManualSlOverrideActive(info.tradingDate)) {
                await this.closeRemainingSiblingPositions(info.tradingDate, info.positionId, info.exitReason, info.tradingSymbol, accountSlot);
            }
        });
    }
    isAccountManager() {
        return 'getAllAccounts' in this.zebuAccount;
    }
    getAllAccountServices() {
        return 'getAllAccounts' in this.zebuAccount ? this.zebuAccount.getAllAccounts() : [this.zebuAccount];
    }
    hasAnyActiveBrokerSession() {
        if ('hasAnyActiveSession' in this.zebuAccount) {
            return this.zebuAccount.hasAnyActiveSession();
        }
        return Boolean(this.zebuAccount.getActiveSession());
    }
    getAccountLock(accountSlot) {
        let lock = this.accountLocks.get(accountSlot);
        if (!lock) {
            lock = new ExecutionLock();
            this.accountLocks.set(accountSlot, lock);
        }
        return lock;
    }
    isManualSlOverrideActive(tradingDate) {
        return Boolean(env.MANUAL_SL_OVERRIDE_DATE && tradingDate && tradingDate === env.MANUAL_SL_OVERRIDE_DATE);
    }
    wireMarketEvents() {
        this.marketData.on('candle_closed', (bar) => {
            if (bar.seriesType === 'SYNTHETIC_SENSEX') {
                void this.onSyntheticCandleClosed(bar);
            }
        });
        this.marketData.on('position_option_tick', (sample) => {
            void this.onActivePositionOptionTick(sample);
        });
        this.marketData.on('status_change', () => {
            void this.emitStateSnapshot();
        });
    }
    /**
     * Ensures default StrategyConfigurations, TradingDays, and StrategyState exist,
     * runs startup broker reconciliation, restores any open position's SL/BE monitoring,
     * and starts the 1-second authoritative IST worker loop.
     */
    async start() {
        await this.ensureConfigAndTodayState();
        // Restore broker sessions across all configured accounts (1..4) in parallel before enabling monitoring
        let hasRestoredSession = false;
        if ('restoreOrReauthenticateAll' in this.zebuAccount) {
            const restored = await this.zebuAccount.restoreOrReauthenticateAll();
            hasRestoredSession = restored.length > 0;
        }
        else {
            const restoredSession = await this.zebuAccount.restoreOrReauthenticate();
            hasRestoredSession = Boolean(restoredSession);
        }
        if (hasRestoredSession) {
            try {
                await this.marketData.startLiveMarketData();
            }
            catch (err) {
                await auditLogger.log('WARNING', 'MARKET', `Startup market-data init deferred: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        await this.reconciliation.reconcile(getIstDateString(this.clock.now()));
        const openPositionsAtStartup = await prisma.positions.findMany({ where: { isOpen: true } });
        for (const pos of openPositionsAtStartup) {
            this.marketData.addActivePositionToken(pos.token);
            this.marketData.zebuWs.subscribe(pos.exchange, pos.token);
            await auditLogger.log('INFO', 'SYSTEM', `[ACC ${pos.accountSlot ?? 1}] Restored open position ${pos.tradingSymbol} qty=${pos.openQuantity}, activeSL=₹${pos.activeStopLoss.toString()}, breakeven=${pos.breakevenActivated}`);
        }
        if (!this.loopTimer) {
            this.loopTimer = setInterval(() => {
                void this.tickClockLoop();
            }, 1000);
        }
        if (!this.reconcileTimer) {
            this.reconcileTimer = setInterval(() => {
                if (this.entryInProgress || this.exitingPositionIds.size > 0)
                    return;
                void this.reconciliation.reconcile(getIstDateString(this.clock.now())).catch(() => { });
            }, 30_000);
        }
        await auditLogger.log('SUCCESS', 'SYSTEM', 'SENSEX Momentum backend strategy engine started');
        await this.emitStateSnapshot();
    }
    stop() {
        if (this.loopTimer) {
            clearInterval(this.loopTimer);
            this.loopTimer = null;
        }
        if (this.reconcileTimer) {
            clearInterval(this.reconcileTimer);
            this.reconcileTimer = null;
        }
    }
    async ensureConfigAndTodayState() {
        const today = getIstDateString(this.clock.now());
        const config = await prisma.strategyConfigurations.upsert({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            create: {
                strategyId: 'SENSEX_MOMENTUM_V1',
                tradingMode: 'PAPER',
            },
            update: {},
        });
        this.marketData.setParityPolicy(config.parityStrikePolicy);
        const tradingDay = await prisma.tradingDays.upsert({
            where: { tradingDate: today },
            create: { tradingDate: today },
            update: {},
        });
        const state = await prisma.strategyState.upsert({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            create: {
                strategyId: 'SENSEX_MOMENTUM_V1',
                tradingDayId: tradingDay.id,
                tradingDate: today,
                status: isBeforeMarketOpen(this.clock.now()) ? 'WAITING_FOR_MARKET_OPEN' : 'WAITING_FOR_SIGNAL',
            },
            update: 
            // If trading date rolled over, reset daily state cleanly (unless an open position still exists)
            {},
        });
        if (state.tradingDate !== today) {
            const openPos = await prisma.positions.findFirst({ where: { isOpen: true } });
            await prisma.strategyState.update({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: {
                    tradingDayId: tradingDay.id,
                    tradingDate: today,
                    dailyLocked: Boolean(openPos),
                    activePositionId: openPos?.id ?? null,
                    activeSignalId: null,
                    status: openPos
                        ? openPos.breakevenActivated
                            ? 'BREAKEVEN_ACTIVE'
                            : 'INITIAL_SL_ACTIVE'
                        : isBeforeMarketOpen(this.clock.now())
                            ? 'WAITING_FOR_MARKET_OPEN'
                            : 'WAITING_FOR_SIGNAL',
                },
            });
            this.lastEvaluatedCandleMs = null;
        }
        return { config, tradingDay };
    }
    /**
     * Clears any pending auto-login retry loop (e.g. when user manually disconnects
     * or manually connects later in the day).
     */
    clearPendingAutoLogin() {
        this.autoLoginPendingForDate = null;
        this.autoLoginPendingBySlot.clear();
    }
    getSchedulerState() {
        return {
            lastAutoLoginSlotKey: this.lastAutoLoginSlotKey,
            autoLoginPendingForDate: this.autoLoginPendingForDate,
            lastMarginRefreshSlotKey: this.lastMarginRefreshSlotKey,
            lastMarketOpenSyncDate: this.lastMarketOpenSyncDate,
        };
    }
    async emitZebuStatusSnapshot() {
        try {
            const status = 'getAggregatedPublicStatus' in this.zebuAccount
                ? await this.zebuAccount.getAggregatedPublicStatus()
                : await this.zebuAccount.getPublicStatus();
            this.emit('zebu_status', status);
        }
        catch {
            // non-fatal
        }
    }
    async executeScheduledAutoLoginForAccount(acc, triggerLabel, tradingDate) {
        const slot = acc.accountSlot ?? 1;
        if (this.autoLoginInFlightBySlot.has(slot))
            return false;
        this.autoLoginInFlightBySlot.add(slot);
        if (slot === 1)
            this.autoLoginInFlight = true;
        try {
            const status = await acc.autoLoginFromSavedCredentials(triggerLabel);
            this.autoLoginPendingBySlot.set(slot, null);
            if (slot === 1)
                this.autoLoginPendingForDate = null;
            await auditLogger.log('SUCCESS', 'AUTO_LOGIN', `[ACC ${slot}] Zebu MYNT auto-login succeeded (${triggerLabel}) | Margin ₹${status.availableMargin ?? '—'}`, { accountSlot: slot, clientIdMasked: status.clientIdMasked, triggerLabel }, tradingDate);
            // Connect/reconnect shared NorenWSTP & subscribe feeds when not connected yet
            try {
                if (!this.marketData.getMarketStatus?.()?.connected) {
                    await this.marketData.startLiveMarketData();
                }
            }
            catch (mdErr) {
                await auditLogger.log('WARNING', 'MARKET', `[ACC ${slot}] Auto-login succeeded, but market-data/TPSeries sync warning: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`, { accountSlot: slot }, tradingDate);
            }
            const openPositions = await prisma.positions.findMany({ where: { isOpen: true } });
            for (const pos of openPositions) {
                this.marketData.addActivePositionToken(pos.token);
                this.marketData.zebuWs.subscribe(pos.exchange, pos.token);
            }
            await this.emitZebuStatusSnapshot();
            await this.emitStateSnapshot();
            return true;
        }
        catch (err) {
            const emsg = err instanceof Error ? err.message : String(err);
            await auditLogger.log('ERROR', 'AUTO_LOGIN', `[ACC ${slot}] Zebu auto-login failed (${triggerLabel}): ${emsg}`, { accountSlot: slot, triggerLabel }, tradingDate);
            return false;
        }
        finally {
            this.autoLoginInFlightBySlot.delete(slot);
            if (slot === 1)
                this.autoLoginInFlight = false;
        }
    }
    /**
     * Executes Monday-Friday scheduled Zebu broker tasks on the 1-second IST clock across ALL 4 accounts in parallel:
     * 1. Primary auto-login at 08:45 AM IST (only when QuickAuth TOTP credentials are configured and not already connected)
     * 2. Every-5-minute failure retry loop from 08:50 to 15:55 IST when primary login failed
     * 3. Auto /Limits margin refresh & WS broadcast every 5 minutes (08:50-15:25 IST, sec >= 10)
     * 4. Market-open 09:15 IST feed + TPSeries backfill sync
     */
    async runBrokerScheduleTick(now = this.clock.now(), today = getIstDateString(now), ist = getIstParts(now)) {
        if (isWeekendIst(now))
            return;
        const accounts = this.getAllAccountServices();
        const isPrimaryMorningSlot = ist.hour === 8 && ist.minute === 45;
        if (isPrimaryMorningSlot) {
            const slotKey = `${today}:${ist.hhmm}`;
            await Promise.allSettled(accounts.map(async (acc) => {
                const s = acc.accountSlot ?? 1;
                if (this.lastAutoLoginSlotKeyBySlot.get(s) === slotKey || this.autoLoginInFlightBySlot.has(s))
                    return;
                this.lastAutoLoginSlotKeyBySlot.set(s, slotKey);
                if (s === 1)
                    this.lastAutoLoginSlotKey = slotKey;
                if (acc.getActiveSession()) {
                    this.autoLoginPendingBySlot.set(s, null);
                    if (s === 1)
                        this.autoLoginPendingForDate = null;
                }
                else {
                    const canAutoLogin = (await acc.hasAutoLoginCredentials?.()) ?? true;
                    if (canAutoLogin) {
                        this.autoLoginPendingBySlot.set(s, today);
                        if (s === 1)
                            this.autoLoginPendingForDate = today;
                        await this.executeScheduledAutoLoginForAccount(acc, 'IST_08:45', today);
                    }
                }
            }));
            return;
        }
        // 5-minute retry loop only for accounts where today's scheduled 08:45 login failed (never after manual disconnect)
        const inMorningRetryWindow = ist.minutesSinceMidnight >= 8 * 60 + 50 && ist.minutesSinceMidnight <= 15 * 60 + 55;
        if (inMorningRetryWindow && ist.minute % 5 === 0) {
            const retrySlot = `${today}:${ist.hhmm}`;
            let didAnyRetry = false;
            await Promise.allSettled(accounts.map(async (acc) => {
                const s = acc.accountSlot ?? 1;
                if (this.autoLoginPendingBySlot.get(s) !== today || this.autoLoginInFlightBySlot.has(s))
                    return;
                if (acc.getActiveSession()) {
                    this.autoLoginPendingBySlot.set(s, null);
                    if (s === 1)
                        this.autoLoginPendingForDate = null;
                    return;
                }
                if (this.lastAutoLoginSlotKeyBySlot.get(s) !== retrySlot) {
                    this.lastAutoLoginSlotKeyBySlot.set(s, retrySlot);
                    if (s === 1)
                        this.lastAutoLoginSlotKey = retrySlot;
                    didAnyRetry = true;
                    await this.executeScheduledAutoLoginForAccount(acc, `IST_RETRY_${ist.hhmm}`, today);
                }
            }));
            if (didAnyRetry)
                return;
        }
        // Auto margin refresh (/Limits) every 5 min between 08:50 and 15:25 IST (second >= 10) across all connected accounts
        if (this.hasAnyActiveBrokerSession()) {
            const inMarginWindow = ist.minutesSinceMidnight >= 8 * 60 + 50 && ist.minutesSinceMidnight <= 15 * 60 + 25;
            if (inMarginWindow && ist.minute % 5 === 0 && ist.second >= 10) {
                const marginSlot = `${today}:${ist.hhmm}`;
                if (this.lastMarginRefreshSlotKey !== marginSlot) {
                    this.lastMarginRefreshSlotKey = marginSlot;
                    if ('refreshAllMargins' in this.zebuAccount) {
                        await this.zebuAccount.refreshAllMargins();
                    }
                    else {
                        await this.zebuAccount.refreshMargin();
                    }
                    await this.emitZebuStatusSnapshot();
                    await this.emitStateSnapshot();
                }
            }
            // Sync market feeds & TPSeries right at 09:15 AM IST market open when already logged in from 08:45
            if (ist.hour === 9 && ist.minute === 15 && this.lastMarketOpenSyncDate !== today) {
                this.lastMarketOpenSyncDate = today;
                try {
                    await this.marketData.startLiveMarketData();
                    await this.emitZebuStatusSnapshot();
                    await this.emitStateSnapshot();
                }
                catch (mdErr) {
                    await auditLogger.log('WARNING', 'MARKET', `09:15 IST market-open feed sync warning: ${mdErr instanceof Error ? mdErr.message : String(mdErr)}`, undefined, today);
                }
            }
        }
    }
    /**
     * 1-second authoritative IST worker loop:
     * - Runs Monday-Friday automated broker login (08:45 AM IST + 5-min retry) & margin refresh
     * - Flushes completed 1-minute candles on minute rollover
     * - Captures 09:15 synthetic opening reference
     * - Marks NO_TRADE_TODAY after 12:00 if no signal occurred
     * - Triggers mandatory 15:15 IST exit for any remaining open position
     * - Updates SystemHealth heartbeat
     */
    async tickClockLoop() {
        if (this.tickInFlight)
            return;
        this.tickInFlight = true;
        try {
            const now = this.clock.now();
            const today = getIstDateString(now);
            const ist = getIstParts(now);
            await this.runBrokerScheduleTick(now, today, ist);
            const holidays = env.EXCHANGE_HOLIDAYS.split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            if (!isExchangeTradingDay(now, holidays)) {
                return;
            }
            this.marketData.candleBuilder.flushElapsedCandles(now);
            const { config, tradingDay } = await this.ensureConfigAndTodayState();
            const state = await prisma.strategyState.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } });
            if (!state)
                return;
            // Update SystemHealth row
            const wsStatus = this.marketData.getMarketStatus();
            const anyBrokerConnected = this.hasAnyActiveBrokerSession();
            try {
                await prisma.systemHealth.upsert({
                    where: { id: 'PRIMARY' },
                    create: {
                        id: 'PRIMARY',
                        brokerConnected: anyBrokerConnected,
                        marketWsConnected: wsStatus.connected,
                        marketFeedStale: wsStatus.stale,
                        reconciliationHealthy: !state.reconciliationRequired,
                        serverTimeIst: formatIstIso(now),
                        lastMarketTickAt: wsStatus.lastMarketTickAt ? new Date(wsStatus.lastMarketTickAt) : null,
                        uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
                    },
                    update: {
                        brokerConnected: anyBrokerConnected,
                        marketWsConnected: wsStatus.connected,
                        marketFeedStale: wsStatus.stale,
                        reconciliationHealthy: !state.reconciliationRequired,
                        serverTimeIst: formatIstIso(now),
                        lastMarketTickAt: wsStatus.lastMarketTickAt ? new Date(wsStatus.lastMarketTickAt) : null,
                        uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
                    },
                });
            }
            catch {
                // non-fatal
            }
            // Keep broker sessions alive (every 5 min) & auto-reconnect Zebu WS if disconnected during market hours
            if (anyBrokerConnected) {
                const nowMs = Date.now();
                if (nowMs - this.lastSessionKeepaliveMs > 300_000) {
                    this.lastSessionKeepaliveMs = nowMs;
                    if ('refreshAllMargins' in this.zebuAccount) {
                        void this.zebuAccount.refreshAllMargins();
                    }
                    else {
                        void this.zebuAccount.refreshMargin();
                    }
                }
                if (!wsStatus.connected && nowMs - this.lastWsReconnectAttemptMs > 60_000) {
                    this.lastWsReconnectAttemptMs = nowMs;
                    void this.marketData.startLiveMarketData().catch(() => { });
                }
            }
            // Fast 5-second reconciliation while any strategy ENTRY BUY order is still OPEN/PENDING on Zebu
            // OR while multiple legs are open (skipped while entryInProgress or any exit is active!)
            if (anyBrokerConnected &&
                !this.entryInProgress &&
                this.exitingPositionIds.size === 0 &&
                Date.now() - this.lastFastEntryReconMs >= 5000) {
                const [pendingEntryCount, openLegCount] = await Promise.all([
                    prisma.orders.count({
                        where: {
                            tradingDate: today,
                            isSimulated: false,
                            purpose: 'ENTRY',
                            transactionType: 'BUY',
                            status: { in: ['PENDING', 'OPEN', 'PARTIALLY_FILLED'] },
                        },
                    }),
                    prisma.positions.count({
                        where: { tradingDate: today, isOpen: true, isSimulated: false },
                    }),
                ]);
                if (pendingEntryCount > 0 || openLegCount > 1) {
                    this.lastFastEntryReconMs = Date.now();
                    void this.reconciliation.reconcile(today).catch(() => { });
                }
            }
            // Fallback option LTP poll every 1s for ALL open positions (only hits REST if WS tick >900ms old)
            if (Date.now() - this.lastPositionPollMs >= 1000) {
                this.lastPositionPollMs = Date.now();
                const openPositions = await prisma.positions.findMany({ where: { tradingDate: today, isOpen: true } });
                await Promise.all(openPositions
                    .filter((openPos) => !this.exitingPositionIds.has(openPos.id))
                    .map(async (openPos) => {
                    const cached = this.marketData.getOptionQuoteByToken(openPos.token);
                    if (cached && Date.now() - cached.timestamp.getTime() < 900)
                        return;
                    const freshQuote = await this.marketData.fetchLiveOptionQuote(openPos.exchange, openPos.token);
                    if (freshQuote) {
                        await this.onActivePositionOptionTick(freshQuote);
                    }
                }));
            }
            // 1. Capture TRUE 09:15:00 IST validated synthetic SENSEX opening reference
            // NEVER uses login-time live LTP after 09:15:10 IST — always fetches the official 09:15 historical bar!
            if (!tradingDay.dayOpenSynthetic && ist.minutesSinceMidnight >= MARKET_OPEN_MIN) {
                const nowMs = Date.now();
                let captured = null;
                if (nowMs - this.lastOpenRefFetchMs >= 5000) {
                    this.lastOpenRefFetchMs = nowMs;
                    const official0915 = await this.marketData.fetchOfficial0915OpeningReference(today);
                    if (official0915) {
                        captured = official0915;
                    }
                }
                // Only allow live parity capture right at market open (09:15:00 - 09:15:10 IST) before 09:15 bar is indexed
                const isAtExactMarketOpen = ist.hour === 9 && ist.minute === 15 && ist.second <= 10;
                if (!captured && isAtExactMarketOpen) {
                    const parity = this.marketData.getLatestParity();
                    if (parity?.valid && parity.syntheticSensex) {
                        const sensexSnap = this.marketData.getLiveSensexSnapshot();
                        captured = {
                            dayOpenSynthetic: parity.syntheticSensex,
                            dayOpenActualIndex: sensexSnap.ltp ? new Decimal(sensexSnap.ltp) : null,
                            strike: parity.strike ?? null,
                            expiry: parity.expiry ?? null,
                            source: 'LIVE_0915_OPEN',
                        };
                    }
                }
                if (captured) {
                    const triggers = computeTriggerLevels(captured.dayOpenSynthetic);
                    await prisma.tradingDays.update({
                        where: { id: tradingDay.id },
                        data: {
                            dayOpenSynthetic: triggers.dayOpenSynthetic.toFixed(4),
                            dayOpenActualIndex: captured.dayOpenActualIndex ? captured.dayOpenActualIndex.toFixed(4) : null,
                            ceTrigger: triggers.ceTrigger.toFixed(4),
                            peTrigger: triggers.peTrigger.toFixed(4),
                            parityStrike: captured.strike,
                            parityExpiry: captured.expiry,
                        },
                    });
                    await auditLogger.log('SUCCESS', 'SIGNAL', `Captured official 09:15 Synthetic SENSEX Day Open=${triggers.dayOpenSynthetic.toFixed(2)} (${captured.source}) | CE Trigger=${triggers.ceTrigger.toFixed(2)} | PE Trigger=${triggers.peTrigger.toFixed(2)}`, { strike: captured.strike, expiry: captured.expiry, source: captured.source }, today);
                    if (state.status === 'WAITING_FOR_MARKET_OPEN') {
                        await this.updateStatus('WAITING_FOR_SIGNAL');
                    }
                }
            }
            // 2. Mandatory 15:15 IST Final Exit for ALL remaining open strategy positions across all accounts IN PARALLEL
            if (isAtOrAfterFinalExitTime(now)) {
                const openPositions = await prisma.positions.findMany({ where: { tradingDate: today, isOpen: true } });
                const bySlot = new Map();
                for (const pos of openPositions) {
                    if (pos.openQuantity > 0 && !this.exitingPositionIds.has(pos.id)) {
                        const s = pos.accountSlot ?? 1;
                        const list = bySlot.get(s) ?? [];
                        list.push(pos);
                        bySlot.set(s, list);
                    }
                }
                if (bySlot.size > 0) {
                    await Promise.allSettled(Array.from(bySlot.entries()).map(async ([slot, slotPositions]) => {
                        for (const pos of slotPositions) {
                            await auditLogger.log('WARNING', 'EXIT', `[ACC ${slot}] 15:15 IST reached; triggering mandatory TIME_EXIT_15_15 for ${pos.tradingSymbol}`, { accountSlot: slot, positionId: pos.id }, today);
                            await this.closePosition(pos.id, 'TIME_EXIT_15_15');
                        }
                    }));
                }
                await this.cancelUnfilledEntryOrdersForDate(today, config.tradingMode);
            }
            // 3. After 12:00 IST, if no trade taken and no open position, mark NO_TRADE_TODAY
            if (isAfterSignalWindow(now) &&
                !tradingDay.tradeTaken &&
                !tradingDay.noTradeMarked &&
                !state.activePositionId &&
                !state.dailyLocked) {
                await prisma.tradingDays.update({
                    where: { id: tradingDay.id },
                    data: { noTradeMarked: true },
                });
                await this.updateStatus('NO_TRADE_TODAY');
                await this.calendarService.recordNoTradeOrBlockedDay({
                    tradingDate: today,
                    strategyStatus: 'NO_TRADE_TODAY',
                    tradeStatus: 'NO_TRADE',
                    reason: 'No valid signal before 12:00 IST.',
                });
                await auditLogger.log('INFO', 'SIGNAL', 'No qualifying signal occurred by 12:00 IST. Marked day as NO_TRADE_TODAY.', undefined, today);
            }
            // 4. Reflect emergency stop / stale feed / broker disconnect status when waiting
            if (config.emergencyStopActive && state.status !== 'EMERGENCY_STOP') {
                await this.updateStatus('EMERGENCY_STOP');
            }
        }
        finally {
            this.tickInFlight = false;
        }
    }
    /**
     * Evaluates a completed 1-minute synthetic SENSEX candle for the first qualifying signal.
     */
    async onSyntheticCandleClosed(candle) {
        const today = getIstDateString(this.clock.now());
        const tradingDay = await prisma.tradingDays.findUnique({ where: { tradingDate: today } });
        const state = await prisma.strategyState.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } });
        const config = await prisma.strategyConfigurations.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } });
        if (!tradingDay || !state || !config || !tradingDay.dayOpenSynthetic)
            return;
        const triggers = computeTriggerLevels(tradingDay.dayOpenSynthetic.toString());
        const evaluation = evaluateCompletedCandleSignal({
            candle,
            triggers,
            dailyLocked: state.dailyLocked || tradingDay.tradeTaken,
            lastEvaluatedMinuteMs: this.lastEvaluatedCandleMs,
        });
        this.lastEvaluatedCandleMs = candle.minuteStart.getTime();
        if (!evaluation.triggered || !evaluation.signalType || !evaluation.triggerLevel || !evaluation.atmStrike) {
            return;
        }
        // Signal detected!
        const signalStatus = evaluation.signalType === 'CE' ? 'CE_SIGNAL_DETECTED' : 'PE_SIGNAL_DETECTED';
        await this.updateStatus(signalStatus);
        const sensexSnap = this.marketData.getLiveSensexSnapshot();
        const { contract, nearestExpiry } = this.marketData.instrumentMaster.findContract(evaluation.signalType, evaluation.atmStrike, today);
        const signalRecord = await prisma.tradingSignals.create({
            data: {
                tradingDayId: tradingDay.id,
                tradingDate: today,
                signalType: evaluation.signalType,
                candleMinuteStart: candle.minuteStart,
                candleCloseSynthetic: candle.close.toFixed(4),
                triggerLevel: evaluation.triggerLevel.toFixed(4),
                dayOpenSynthetic: triggers.dayOpenSynthetic.toFixed(4),
                actualSensexAtSignal: sensexSnap.ltp ? new Decimal(sensexSnap.ltp).toFixed(4) : null,
                calculatedAtmStrike: evaluation.atmStrike,
                selectedContractId: contract?.id ?? null,
                accepted: false,
            },
        });
        await auditLogger.log('SUCCESS', 'SIGNAL', evaluation.reason, {
            signalId: signalRecord.id,
            atmStrike: evaluation.atmStrike,
            contract: contract?.tradingSymbol ?? null,
        });
        // Validate contract before proceeding
        await this.updateStatus('CONTRACT_VALIDATION');
        const validation = validateOptionContract(contract, {
            optionType: evaluation.signalType,
            strike: evaluation.atmStrike,
            expiryDate: nearestExpiry ?? '',
            todayIst: today,
        });
        if (!validation.valid || !contract) {
            const reason = `Contract validation blocked order: ${validation.errors.join('; ')}`;
            await prisma.tradingSignals.update({
                where: { id: signalRecord.id },
                data: { rejectionReason: reason },
            });
            await auditLogger.recordRiskEvent('CONTRACT_INVALID', 'CRITICAL', reason, { signalId: signalRecord.id }, today);
            await this.updateStatus('WAITING_FOR_SIGNAL');
            return;
        }
        // Subscribe to the selected option contract for live premium ticks
        this.marketData.subscribeOptionContract(contract);
        // Permanently lock strategy for today once the first valid signal is accepted
        await prisma.$transaction([
            prisma.tradingSignals.update({
                where: { id: signalRecord.id },
                data: { accepted: true },
            }),
            prisma.tradingDays.update({
                where: { id: tradingDay.id },
                data: { tradeTaken: true },
            }),
            prisma.strategyState.update({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: { dailyLocked: true, activeSignalId: signalRecord.id },
            }),
        ]);
        // In LIVE_MANUAL mode, wait for explicit user approval
        if (config.tradingMode === 'LIVE_MANUAL') {
            await auditLogger.log('WARNING', 'SIGNAL', `LIVE MANUAL MODE: Signal ${signalRecord.id} (${contract.tradingSymbol}) awaiting user approval.`, { signalId: signalRecord.id });
            await this.emitStateSnapshot();
            return;
        }
        await this.executeEntryForSignal(signalRecord.id, contract);
    }
    /**
     * Executes the option BUY order for an accepted signal (or approved LIVE_MANUAL signal)
     * across ALL enabled Zebu accounts (Account 1..Account 4) simultaneously in parallel.
     */
    async executeEntryForSignal(signalId, contractOverride) {
        this.entryInProgress = true;
        try {
            const today = getIstDateString(this.clock.now());
            const [config, state, signal, tradingDay] = await Promise.all([
                prisma.strategyConfigurations.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } }),
                prisma.strategyState.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } }),
                prisma.tradingSignals.findUnique({ where: { id: signalId }, include: { selectedContract: true } }),
                prisma.tradingDays.findUnique({ where: { tradingDate: today } }),
            ]);
            if (!config || !state || !signal || !tradingDay) {
                throw new Error('Missing strategy state or signal for entry execution.');
            }
            const targetAccounts = 'getExecutableAccounts' in this.zebuAccount
                ? await this.zebuAccount.getExecutableAccounts(config.tradingMode)
                : [this.zebuAccount];
            if (targetAccounts.length === 0) {
                await auditLogger.recordRiskEvent('ENTRY_RISK_BLOCKED', 'CRITICAL', 'No enabled Zebu accounts available to execute strategy signal.', { signalId }, today);
                await this.updateStatus('DAILY_TRADE_LIMIT_REACHED');
                return;
            }
            // Check if Multi-Strike Capital Distribution is enabled with >1 strike
            if (this.multiStrikeService) {
                const msCfg = await this.multiStrikeService.getOrCreateConfig();
                if (msCfg.enabled && msCfg.strikeCount > 1 && isAllowedStrikeCount(msCfg.strikeCount)) {
                    await this.executeMultiStrikeEntryAcrossAccounts({
                        accounts: targetAccounts,
                        today,
                        tradingDayId: tradingDay.id,
                        signalId: signal.id,
                        direction: signal.signalType,
                        signalSpot: new Decimal(signal.candleCloseSynthetic.toString()),
                        strikeCount: msCfg.strikeCount,
                        capitalPercentage: new Decimal(msCfg.capitalPercentage.toString()),
                        tradingMode: config.tradingMode,
                        productType: config.productType,
                        executionOrderPolicy: config.executionOrderPolicy,
                        marketableLimitBufferPct: new Decimal(config.marketableLimitBufferPct.toString()),
                    });
                    return;
                }
            }
            const contract = contractOverride ??
                (signal.selectedContract
                    ? {
                        id: signal.selectedContract.id,
                        underlying: 'SENSEX',
                        exchange: signal.selectedContract.exchange,
                        token: signal.selectedContract.token,
                        tradingSymbol: signal.selectedContract.tradingSymbol,
                        optionType: signal.selectedContract.optionType,
                        strike: signal.selectedContract.strike,
                        expiryDate: signal.selectedContract.expiryDate,
                        isWeekly: signal.selectedContract.isWeekly,
                        lotSize: signal.selectedContract.lotSize,
                        tickSize: new Decimal(signal.selectedContract.tickSize.toString()),
                        isEnabled: signal.selectedContract.isEnabled,
                        verifiedAt: signal.selectedContract.verifiedAt,
                    }
                    : null);
            if (!contract) {
                throw new Error('No verified option contract attached to signal.');
            }
            // Fetch shared live option quote once before dispatching parallel account entries
            const optionQuote = await this.marketData.fetchLiveOptionQuote(contract.exchange, contract.token, contract);
            if (!optionQuote || optionQuote.ltp.lte(0)) {
                await auditLogger.recordRiskEvent('MISSING_OPTION_QUOTE', 'CRITICAL', `Cannot execute entry for ${contract.tradingSymbol}: live option premium quote unavailable.`, { signalId }, today);
                await this.calendarService.recordNoTradeOrBlockedDay({
                    tradingDate: today,
                    strategyStatus: 'MARKET_DATA_STALE',
                    tradeStatus: 'BLOCKED',
                    reason: 'Market data unavailable: live option premium quote missing.',
                    signalDirection: signal.signalType,
                });
                return;
            }
            await this.updateStatus('ENTRY_ORDER_PENDING');
            const wsStatus = this.marketData.getMarketStatus();
            const dailyPerf = await prisma.dailyPerformance.findUnique({ where: { tradingDate: today } });
            const realizedDailyPnl = dailyPerf ? new Decimal(dailyPerf.netPnl.toString()) : new Decimal(0);
            // Dispatch entry across ALL enabled accounts simultaneously in parallel
            const results = await Promise.allSettled(targetAccounts.map((acc) => this.getAccountLock(acc.accountSlot ?? 1).withLock(async () => {
                const slot = acc.accountSlot ?? 1;
                const existingSlotPos = await prisma.positions.findFirst({
                    where: { tradingDate: today, isOpen: true, accountSlot: slot },
                });
                const allocation = await this.capitalService.evaluateForOrderOrPreview({
                    accountSlot: slot,
                    optionPremium: optionQuote.ltp,
                    lotSize: contract.lotSize,
                    tickSize: contract.tickSize,
                    persistAudit: true,
                    tradingDate: today,
                });
                if (!allocation.allowed || allocation.approvedLots <= 0 || allocation.approvedQuantity <= 0) {
                    const blockReason = `[ACC ${slot}] ${allocation.rejectionReason ?? 'Capital allocation validation failed.'}`;
                    await auditLogger.recordRiskEvent('CAPITAL_ALLOCATION_BLOCKED', 'CRITICAL', blockReason, {
                        accountSlot: slot,
                        signalId,
                        allocationMode: allocation.allocationMode,
                        validationStatus: allocation.validationStatus,
                        requestedLots: allocation.requestedLots,
                        allocatedCapital: allocation.allocatedCapital.toFixed(2),
                    }, today);
                    return { filled: false, slot, reason: blockReason };
                }
                const session = acc.getActiveSession();
                const risk = evaluateEntryRisk({
                    config: {
                        tradingMode: config.tradingMode,
                        parityPolicyConfirmed: config.parityPolicyConfirmed,
                        lotSizeConfirmed: config.lotSizeConfirmed,
                        confirmedLotSize: config.confirmedLotSize,
                        numberOfLots: allocation.approvedLots,
                        maxQuantityLimit: config.maxQuantityLimit,
                        maxDailyLossLimit: new Decimal(config.maxDailyLossLimit.toString()),
                        maxOrderValueLimit: new Decimal(config.maxOrderValueLimit.toString()),
                        newEntriesEnabled: config.newEntriesEnabled,
                        emergencyStopActive: config.emergencyStopActive,
                    },
                    contract,
                    estimatedOptionPrice: optionQuote.ltp,
                    brokerAuthenticated: Boolean(session),
                    bfoEnabled: Boolean(session?.enabledExchanges.includes('BFO')),
                    marketDataHealthy: config.tradingMode === 'PAPER' ? true : wsStatus.connected && !wsStatus.stale,
                    dailyLocked: false,
                    reconciliationRequired: false,
                    hasOpenPositionOrPendingOrder: Boolean(existingSlotPos),
                    availableMargin: session?.availableMargin ?? null,
                    realizedDailyPnl,
                });
                if (!risk.allowed) {
                    const blockReason = `[ACC ${slot}] Entry order blocked by risk manager: ${risk.reasons.join(' | ')}`;
                    await auditLogger.recordRiskEvent('ENTRY_RISK_BLOCKED', 'WARNING', blockReason, { accountSlot: slot, signalId, contract: contract.tradingSymbol }, today);
                    return { filled: false, slot, reason: blockReason };
                }
                const maxBudgetForUnits = allocation.effectiveSpendingCeiling.minus(allocation.estimatedCharges);
                const maxAcceptableUnitPrice = roundToTickSize(maxBudgetForUnits.div(risk.orderQuantity), contract.tickSize, 'DOWN');
                const freezeQty = contract.freezeQty && contract.freezeQty >= contract.lotSize
                    ? contract.freezeQty
                    : DEFAULT_BFO_SENSEX_FREEZE_QTY;
                const entrySlices = splitByFreezeQuantity(risk.orderQuantity, contract.lotSize, freezeQty);
                let totalFilledQty = 0;
                let totalPendingQty = 0;
                let totalWeightedValue = new Decimal(0);
                let firstInternalOrderId = '';
                let firstBrokerOrderId = null;
                let isSimulatedResult = config.tradingMode === 'PAPER';
                let lastStatus = 'FAILED';
                let lastRejectionReason;
                for (let cIdx = 0; cIdx < entrySlices.length; cIdx++) {
                    const sliceQty = entrySlices[cIdx];
                    const sliceKey = entrySlices.length === 1
                        ? `ENTRY_${today}_${signalId}_ACC${slot}`
                        : `ENTRY_${today}_${signalId}_ACC${slot}_C${cIdx}`;
                    const sliceRes = await this.orderEngine.submitAndVerifyOrder({
                        idempotencyKey: sliceKey,
                        accountSlot: slot,
                        tradingDayId: tradingDay.id,
                        tradingDate: today,
                        signalId,
                        tradingMode: config.tradingMode,
                        contract,
                        side: 'BUY',
                        quantity: sliceQty,
                        referenceOptionLtp: optionQuote.ltp,
                        maxAcceptableUnitPrice,
                        productType: config.productType,
                        executionPolicy: config.executionOrderPolicy,
                        marketableLimitBufferPct: new Decimal(config.marketableLimitBufferPct.toString()),
                        purpose: 'ENTRY',
                    });
                    if (!firstInternalOrderId)
                        firstInternalOrderId = sliceRes.internalOrderId;
                    if (!firstBrokerOrderId && sliceRes.brokerOrderId)
                        firstBrokerOrderId = sliceRes.brokerOrderId;
                    isSimulatedResult = sliceRes.isSimulated;
                    lastStatus = sliceRes.status;
                    if (sliceRes.rejectionReason)
                        lastRejectionReason = sliceRes.rejectionReason;
                    totalPendingQty += sliceRes.pendingQuantity;
                    if (sliceRes.filledQuantity > 0 && sliceRes.averageFillPrice) {
                        totalFilledQty += sliceRes.filledQuantity;
                        totalWeightedValue = totalWeightedValue.plus(sliceRes.averageFillPrice.mul(sliceRes.filledQuantity));
                    }
                }
                const avgFill = totalFilledQty > 0 ? totalWeightedValue.div(totalFilledQty) : null;
                if (totalFilledQty > 0 && avgFill) {
                    const slState = computeInitialStopLossState(avgFill);
                    const position = await prisma.positions.create({
                        data: {
                            accountSlot: slot,
                            accountClientId: session?.clientId ?? null,
                            tradingDayId: tradingDay.id,
                            tradingDate: today,
                            contractId: contract.id ?? null,
                            tradingMode: config.tradingMode,
                            isSimulated: isSimulatedResult,
                            exchange: contract.exchange,
                            token: contract.token,
                            tradingSymbol: contract.tradingSymbol,
                            optionType: contract.optionType,
                            strike: contract.strike,
                            expiry: contract.expiryDate,
                            lotSize: contract.lotSize,
                            lots: Math.ceil(totalFilledQty / contract.lotSize),
                            openQuantity: totalFilledQty,
                            totalEntryQuantity: totalFilledQty,
                            averageEntryPrice: slState.entryPrice.toFixed(4),
                            initialStopLoss: slState.initialStopLoss.toFixed(4),
                            activeStopLoss: slState.activeStopLoss.toFixed(4),
                            breakevenTriggerPrice: slState.breakevenTriggerPrice.toFixed(4),
                            breakevenActivated: false,
                            lastOptionLtp: optionQuote.ltp.toFixed(4),
                            isOpen: true,
                        },
                    });
                    this.marketData.setActivePositionToken(contract.token);
                    await this.orderEngine.ensureBrokerStopLossCoverage({
                        accountSlot: slot,
                        tradingMode: config.tradingMode,
                        tradingDayId: tradingDay.id,
                        tradingDate: today,
                        positionId: position.id,
                        contract,
                        targetQuantity: totalFilledQty,
                        stopLossTriggerPrice: slState.initialStopLoss,
                        breakevenActivated: false,
                        productType: config.productType,
                    });
                    const actualCommitted = slState.entryPrice.mul(totalFilledQty).plus(allocation.estimatedCharges);
                    await this.capitalService.recordActualCapitalCommitted(today, actualCommitted, slot);
                    await auditLogger.log('SUCCESS', 'STOPLOSS', `[ACC ${slot}] Position opened: ${contract.tradingSymbol} qty=${totalFilledQty} @ ₹${slState.entryPrice.toFixed(2)} | Initial SL=₹${slState.initialStopLoss.toFixed(2)} | BE Trigger=₹${slState.breakevenTriggerPrice.toFixed(2)}`, { accountSlot: slot, positionId: position.id, partialFill: totalPendingQty > 0 }, today);
                    return {
                        filled: true,
                        slot,
                        positionId: position.id,
                        internalOrderId: firstInternalOrderId,
                        brokerOrderId: firstBrokerOrderId,
                        approvedLots: allocation.approvedLots,
                        requestedQty: risk.orderQuantity,
                        filledQty: totalFilledQty,
                        slState,
                    };
                }
                return {
                    filled: false,
                    slot,
                    reason: lastRejectionReason ?? `Entry order did not fill (status=${lastStatus})`,
                };
            })));
            const filledOutcomes = results
                .filter((r) => r.status === 'fulfilled' && r.value.filled)
                .map((r) => r.value)
                .sort((a, b) => a.slot - b.slot);
            if (filledOutcomes.length > 0) {
                const primary = filledOutcomes[0];
                const totalReqLots = filledOutcomes.reduce((s, o) => s + o.approvedLots, 0);
                const totalReqQty = filledOutcomes.reduce((s, o) => s + o.requestedQty, 0);
                const totalFillQty = filledOutcomes.reduce((s, o) => s + o.filledQty, 0);
                await prisma.strategyState.update({
                    where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                    data: {
                        activePositionId: primary.positionId,
                        status: 'INITIAL_SL_ACTIVE',
                    },
                });
                await this.calendarService.recordEntryExecution({
                    tradingDate: today,
                    tradingDayId: tradingDay.id,
                    signalDetails: {
                        signalId: signal.id,
                        signalType: signal.signalType,
                        candleCloseSynthetic: signal.candleCloseSynthetic.toString(),
                        detectedAt: signal.detectedAt.toISOString(),
                    },
                    contractDetails: {
                        tradingSymbol: contract.tradingSymbol,
                        strike: contract.strike,
                        expiry: contract.expiryDate,
                        lotSize: contract.lotSize,
                    },
                    signalDirection: contract.optionType,
                    orderId: primary.internalOrderId,
                    brokerOrderId: primary.brokerOrderId,
                    requestedLots: totalReqLots,
                    requestedQuantity: totalReqQty,
                    filledLots: Math.floor(totalFillQty / contract.lotSize),
                    filledQuantity: totalFillQty,
                    entryPremium: optionQuote.ltp,
                    averageEntryPrice: primary.slState.entryPrice,
                    entryTimestamp: this.clock.now(),
                    initialStopLoss: primary.slState.initialStopLoss,
                    breakevenPrice: primary.slState.breakevenTriggerPrice,
                });
            }
            else {
                const firstReason = results
                    .map((r) => (r.status === 'fulfilled' ? r.value.reason : String(r.reason)))
                    .find(Boolean);
                await this.calendarService.recordNoTradeOrBlockedDay({
                    tradingDate: today,
                    strategyStatus: 'DAILY_TRADE_LIMIT_REACHED',
                    tradeStatus: 'BLOCKED',
                    reason: firstReason ?? 'Entry orders did not fill across enabled accounts.',
                    signalDirection: signal.signalType,
                });
                await this.updateStatus('DAILY_TRADE_LIMIT_REACHED');
            }
            await this.emitStateSnapshot();
        }
        finally {
            this.entryInProgress = false;
        }
    }
    /**
     * Executes Multi-Strike Equal-Capital Distribution (2, 3, 5, 7, 9, or 11 strikes)
     * concurrently in parallel across all enabled Zebu accounts, using each account's own live margin.
     */
    async executeMultiStrikeEntryAcrossAccounts(params) {
        if (!this.multiStrikeService)
            return;
        const contracts = this.marketData.instrumentMaster.getCachedContracts();
        const nearestExpiry = selectNearestEligibleWeeklyExpiry(contracts, params.today);
        if (!nearestExpiry) {
            await auditLogger.recordRiskEvent('MULTISTRIKE_BLOCKED', 'CRITICAL', 'No eligible weekly BFO SENSEX expiry available.', { signalId: params.signalId }, params.today);
            await this.updateStatus('DAILY_TRADE_LIMIT_REACHED');
            return;
        }
        const selection = selectMultiStrikeContracts({
            contracts,
            direction: params.direction,
            underlyingSpot: params.signalSpot,
            expiryDate: nearestExpiry,
            strikeCount: params.strikeCount,
        });
        if (!selection.valid) {
            await auditLogger.recordRiskEvent('MULTISTRIKE_BLOCKED', 'CRITICAL', selection.reason ?? 'Multi-strike contract selection failed.', { signalId: params.signalId }, params.today);
            await this.updateStatus('DAILY_TRADE_LIMIT_REACHED');
            return;
        }
        const legInputs = await Promise.all(selection.legs.map(async (leg) => {
            this.marketData.subscribeOptionContract(leg.contract);
            const q = await this.marketData.fetchLiveOptionQuote(leg.contract.exchange, leg.contract.token, leg.contract);
            return {
                leg,
                livePremium: q?.ltp ?? null,
                quoteTimestamp: q?.timestamp ?? null,
                freezeQuantity: leg.contract.freezeQty,
            };
        }));
        await this.updateStatus('ENTRY_ORDER_PENDING');
        const accountOutcomes = await Promise.allSettled(params.accounts.map((acc) => this.getAccountLock(acc.accountSlot ?? 1).withLock(() => this.executeMultiStrikeForSingleAccount(acc, selection, legInputs, params))));
        const anyPrimary = accountOutcomes
            .filter((r) => r.status === 'fulfilled')
            .map((r) => r.value)
            .filter((v) => Boolean(v.primaryPositionId))
            .sort((a, b) => a.slot - b.slot)[0];
        if (anyPrimary?.primaryPositionId) {
            await prisma.strategyState.update({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: { activePositionId: anyPrimary.primaryPositionId, status: 'INITIAL_SL_ACTIVE' },
            });
        }
        else {
            await this.updateStatus('DAILY_TRADE_LIMIT_REACHED');
        }
        await this.emitStateSnapshot();
    }
    async executeMultiStrikeForSingleAccount(acc, selection, legInputs, params) {
        const slot = acc.accountSlot ?? 1;
        const executionGroupId = `MS_${params.today}_${params.signalId}_ACC${slot}`;
        const session = acc.getActiveSession();
        const funds = await this.capitalService.getVerifiedFundsSnapshot(slot);
        if (!funds.verified || !funds.availableFunds || funds.availableFunds.lte(0)) {
            const reason = funds.reason ?? `[ACC ${slot}] Multi-strike blocked: live Zebu account balance could not be verified.`;
            await auditLogger.recordRiskEvent('MULTISTRIKE_BLOCKED', 'CRITICAL', reason, { accountSlot: slot, executionGroupId }, params.today);
            return { primaryPositionId: null, slot };
        }
        const allocation = calculateMultiStrikeAllocation({
            accountBalance: funds.availableFunds,
            capitalPercentage: params.capitalPercentage,
            strikeCount: params.strikeCount,
            legs: legInputs,
        });
        if (!allocation.allowed) {
            await this.multiStrikeService.recordExecutionAudit({
                accountSlot: slot,
                executionGroupId,
                tradingDate: params.today,
                signalId: params.signalId,
                direction: params.direction,
                allocation,
                status: 'BLOCKED',
                failureReason: allocation.reason,
            });
            await auditLogger.recordRiskEvent('MULTISTRIKE_BLOCKED', 'CRITICAL', `[ACC ${slot}] ${allocation.reason ?? 'Multi-strike allocation blocked.'}`, { accountSlot: slot, executionGroupId }, params.today);
            return { primaryPositionId: null, slot };
        }
        await this.multiStrikeService.recordExecutionAudit({
            accountSlot: slot,
            executionGroupId,
            tradingDate: params.today,
            signalId: params.signalId,
            direction: params.direction,
            allocation,
            status: 'VALIDATED',
        });
        let filledLegsCount = 0;
        let failedLegsCount = 0;
        let totalActualDeployed = new Decimal(0);
        let primaryPositionId = null;
        const legExecutionResults = [];
        const filledLegsForSl = [];
        for (let i = 0; i < allocation.legs.length; i++) {
            const legAlloc = allocation.legs[i];
            const contract = selection.legs[i].contract;
            let legFilledQty = 0;
            let legWeightedValue = new Decimal(0);
            const childOrderIds = [];
            const maxBudgetForUnits = legAlloc.intendedCapital.minus(legAlloc.estimatedEntryCharges);
            const maxUnitPrice = roundToTickSize(maxBudgetForUnits.div(legAlloc.executableQuantity), contract.tickSize, 'DOWN');
            for (let cIdx = 0; cIdx < legAlloc.childOrderQuantities.length; cIdx++) {
                const childQty = legAlloc.childOrderQuantities[cIdx];
                const res = await this.orderEngine.submitAndVerifyOrder({
                    idempotencyKey: `${executionGroupId}_${contract.token}_C${cIdx}`,
                    accountSlot: slot,
                    tradingDayId: params.tradingDayId,
                    tradingDate: params.today,
                    signalId: params.signalId,
                    tradingMode: params.tradingMode,
                    contract,
                    side: 'BUY',
                    quantity: childQty,
                    referenceOptionLtp: legAlloc.livePremium,
                    maxAcceptableUnitPrice: maxUnitPrice,
                    productType: params.productType,
                    executionPolicy: params.executionOrderPolicy,
                    marketableLimitBufferPct: params.marketableLimitBufferPct,
                    purpose: 'ENTRY',
                });
                if (res.brokerOrderId)
                    childOrderIds.push(res.brokerOrderId);
                if (res.filledQuantity > 0 && res.averageFillPrice) {
                    legFilledQty += res.filledQuantity;
                    legWeightedValue = legWeightedValue.plus(res.averageFillPrice.mul(res.filledQuantity));
                }
            }
            if (legFilledQty > 0) {
                filledLegsCount += 1;
                const avgEntry = legWeightedValue.div(legFilledQty);
                totalActualDeployed = totalActualDeployed.plus(legWeightedValue);
                const slState = computeInitialStopLossState(avgEntry);
                const pos = await prisma.positions.create({
                    data: {
                        accountSlot: slot,
                        accountClientId: session?.clientId ?? null,
                        tradingDayId: params.tradingDayId,
                        tradingDate: params.today,
                        contractId: contract.id ?? null,
                        tradingMode: params.tradingMode,
                        isSimulated: params.tradingMode === 'PAPER',
                        exchange: contract.exchange,
                        token: contract.token,
                        tradingSymbol: contract.tradingSymbol,
                        optionType: contract.optionType,
                        strike: contract.strike,
                        expiry: contract.expiryDate,
                        lotSize: contract.lotSize,
                        lots: Math.ceil(legFilledQty / contract.lotSize),
                        openQuantity: legFilledQty,
                        totalEntryQuantity: legFilledQty,
                        averageEntryPrice: slState.entryPrice.toFixed(4),
                        initialStopLoss: slState.initialStopLoss.toFixed(4),
                        activeStopLoss: slState.activeStopLoss.toFixed(4),
                        breakevenTriggerPrice: slState.breakevenTriggerPrice.toFixed(4),
                        breakevenActivated: false,
                        lastOptionLtp: legAlloc.livePremium.toFixed(4),
                        isOpen: true,
                    },
                });
                if (!primaryPositionId)
                    primaryPositionId = pos.id;
                this.marketData.addActivePositionToken(contract.token);
                filledLegsForSl.push({
                    positionId: pos.id,
                    contract,
                    filledQty: legFilledQty,
                    initialStopLoss: slState.initialStopLoss,
                });
                legExecutionResults.push({
                    role: legAlloc.roleLabel,
                    strike: legAlloc.strike,
                    tradingSymbol: contract.tradingSymbol,
                    intendedCapital: legAlloc.intendedCapital.toFixed(2),
                    executableQty: legAlloc.executableQuantity,
                    filledQty: legFilledQty,
                    avgEntryPrice: avgEntry.toFixed(2),
                    actualDeployed: legWeightedValue.toFixed(2),
                    orderIds: childOrderIds,
                    status: legFilledQty === legAlloc.executableQuantity ? 'COMPLETE' : 'PARTIAL',
                });
            }
            else {
                failedLegsCount += 1;
                legExecutionResults.push({
                    role: legAlloc.roleLabel,
                    strike: legAlloc.strike,
                    tradingSymbol: contract.tradingSymbol,
                    intendedCapital: legAlloc.intendedCapital.toFixed(2),
                    executableQty: legAlloc.executableQuantity,
                    filledQty: 0,
                    orderIds: childOrderIds,
                    status: 'FAILED',
                });
            }
        }
        for (const item of filledLegsForSl) {
            await this.orderEngine.ensureBrokerStopLossCoverage({
                accountSlot: slot,
                tradingMode: params.tradingMode,
                tradingDayId: params.tradingDayId,
                tradingDate: params.today,
                positionId: item.positionId,
                contract: item.contract,
                targetQuantity: item.filledQty,
                stopLossTriggerPrice: item.initialStopLoss,
                breakevenActivated: false,
                productType: params.productType,
            });
        }
        const finalAuditStatus = filledLegsCount === allocation.legs.length
            ? 'COMPLETE'
            : filledLegsCount > 0
                ? 'PARTIAL_EXECUTION'
                : 'FAILED';
        await this.multiStrikeService.recordExecutionAudit({
            accountSlot: slot,
            executionGroupId,
            tradingDate: params.today,
            signalId: params.signalId,
            direction: params.direction,
            allocation,
            status: finalAuditStatus,
            failureReason: finalAuditStatus === 'PARTIAL_EXECUTION'
                ? `[ACC ${slot}] ${filledLegsCount}/${allocation.legs.length} legs filled; ${failedLegsCount} leg(s) failed. Filled legs remain SL/BE protected.`
                : finalAuditStatus === 'FAILED'
                    ? `[ACC ${slot}] All multi-strike legs failed to fill.`
                    : null,
            legExecutionResults,
            totalActualDeployed,
        });
        if (finalAuditStatus === 'PARTIAL_EXECUTION') {
            await auditLogger.recordRiskEvent('MULTISTRIKE_PARTIAL_EXECUTION', 'CRITICAL', `[ACC ${slot}] Multi-strike partial execution: ${filledLegsCount}/${allocation.legs.length} legs filled. Every filled leg is actively monitored with 50% SL & 30% breakeven.`, { accountSlot: slot, executionGroupId }, params.today);
        }
        if (primaryPositionId) {
            await this.capitalService.recordActualCapitalCommitted(params.today, totalActualDeployed, slot);
        }
        return { primaryPositionId, slot };
    }
    /**
     * Monitors actual option premium ticks continuously for 50% SL and 30% breakeven protection
     * in parallel across ALL open account slots (1..4).
     */
    async onActivePositionOptionTick(sample) {
        const matchingPositions = await prisma.positions.findMany({
            where: { isOpen: true, token: sample.token },
        });
        if (matchingPositions.length === 0)
            return;
        const positionsBySlot = new Map();
        for (const pos of matchingPositions) {
            const slot = pos.accountSlot ?? 1;
            const arr = positionsBySlot.get(slot) ?? [];
            arr.push(pos);
            positionsBySlot.set(slot, arr);
        }
        await Promise.allSettled(Array.from(positionsBySlot.entries()).map(async ([slot, slotPositions]) => {
            for (const pos of slotPositions) {
                if (this.exitingPositionIds.has(pos.id))
                    continue;
                if (this.isManualSlOverrideActive(pos.tradingDate)) {
                    await prisma.positions.update({
                        where: { id: pos.id },
                        data: { lastOptionLtp: sample.ltp.toFixed(4) },
                    });
                    if (Date.now() - this.lastPositionEmitMs >= 150) {
                        this.lastPositionEmitMs = Date.now();
                        await this.emitStateSnapshot();
                    }
                    continue;
                }
                const slState = {
                    entryPrice: new Decimal(pos.averageEntryPrice.toString()),
                    initialStopLoss: new Decimal(pos.initialStopLoss.toString()),
                    activeStopLoss: new Decimal(pos.activeStopLoss.toString()),
                    breakevenTriggerPrice: new Decimal(pos.breakevenTriggerPrice.toString()),
                    breakevenActivated: pos.breakevenActivated,
                };
                const evalRes = evaluateOptionPremiumTick(slState, sample.ltp);
                if (evalRes.breakevenJustActivated && !this.promotingBreakevenIds.has(pos.id)) {
                    const triggeredByAtm = await this.isAtmPosition(pos);
                    const allSameDayOpen = triggeredByAtm
                        ? await prisma.positions.findMany({ where: { tradingDate: pos.tradingDate, isOpen: true } })
                        : [pos];
                    const legsToPromote = (triggeredByAtm
                        ? allSameDayOpen.filter((leg) => (leg.accountSlot ?? 1) === slot && !leg.breakevenActivated)
                        : [pos]).filter((leg) => !this.promotingBreakevenIds.has(leg.id) && !this.exitingPositionIds.has(leg.id));
                    if (legsToPromote.length === 0) {
                        continue;
                    }
                    for (const leg of legsToPromote) {
                        this.promotingBreakevenIds.add(leg.id);
                    }
                    try {
                        const nowTime = this.clock.now();
                        await prisma.$transaction([
                            ...legsToPromote.map((leg) => {
                                const legEntry = new Decimal(leg.averageEntryPrice.toString());
                                const legCurrentSl = new Decimal(leg.activeStopLoss.toString());
                                const nextSl = Decimal.max(legCurrentSl, legEntry);
                                return prisma.positions.update({
                                    where: { id: leg.id },
                                    data: {
                                        activeStopLoss: nextSl.toFixed(4),
                                        breakevenActivated: true,
                                        breakevenActivatedAt: nowTime,
                                        ...(leg.id === pos.id ? { lastOptionLtp: sample.ltp.toFixed(4) } : {}),
                                    },
                                });
                            }),
                            prisma.strategyState.update({
                                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                                data: { status: 'BREAKEVEN_ACTIVE' },
                            }),
                        ]);
                        await this.calendarService.recordBreakevenActivated(pos.tradingDate, evalRes.nextState.activeStopLoss, nowTime);
                        await auditLogger.log('SUCCESS', 'BREAKEVEN', triggeredByAtm
                            ? `[ACC ${slot}] ATM Breakeven activated by ${pos.tradingSymbol} (LTP ₹${sample.ltp.toFixed(2)} >= ₹${slState.breakevenTriggerPrice.toFixed(2)}). Moved ALL ${legsToPromote.length} open leg(s) in Account ${slot} to Entry breakeven SL.`
                            : `[ACC ${slot}] Breakeven activated for non-ATM leg ${pos.tradingSymbol} (LTP ₹${sample.ltp.toFixed(2)} >= ₹${slState.breakevenTriggerPrice.toFixed(2)}). SL moved to Entry ₹${evalRes.nextState.activeStopLoss.toFixed(2)}.`, { accountSlot: slot, triggeringPositionId: pos.id, triggeredByAtm, promotedSymbols: legsToPromote.map((l) => l.tradingSymbol) });
                        const cfgForBe = await prisma.strategyConfigurations.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } });
                        const cachedContracts = this.marketData.instrumentMaster.getCachedContracts();
                        for (const leg of legsToPromote) {
                            const legEntry = new Decimal(leg.averageEntryPrice.toString());
                            const legCurrentSl = new Decimal(leg.activeStopLoss.toString());
                            const nextSl = Decimal.max(legCurrentSl, legEntry);
                            const cachedBeContract = cachedContracts.find((c) => c.token === leg.token && c.exchange === leg.exchange);
                            const legLiveLtp = leg.id === pos.id
                                ? sample.ltp
                                : this.marketData.getOptionQuoteByToken?.(leg.token)?.ltp ??
                                    (leg.lastOptionLtp ? new Decimal(leg.lastOptionLtp.toString()) : null);
                            await this.orderEngine.modifyBrokerStopLossToBreakeven({
                                accountSlot: leg.accountSlot ?? slot,
                                tradingMode: leg.tradingMode,
                                tradingDate: leg.tradingDate,
                                positionId: leg.id,
                                contract: {
                                    id: leg.contractId ?? undefined,
                                    underlying: 'SENSEX',
                                    exchange: leg.exchange,
                                    token: leg.token,
                                    tradingSymbol: leg.tradingSymbol,
                                    optionType: leg.optionType,
                                    strike: leg.strike,
                                    expiryDate: leg.expiry,
                                    isWeekly: true,
                                    lotSize: leg.lotSize,
                                    freezeQty: cachedBeContract?.freezeQty ?? DEFAULT_BFO_SENSEX_FREEZE_QTY,
                                    tickSize: cachedBeContract?.tickSize ?? new Decimal('0.05'),
                                    isEnabled: true,
                                    verifiedAt: new Date(),
                                },
                                openQuantity: leg.openQuantity,
                                breakevenPrice: nextSl,
                                productType: cfgForBe?.productType ?? 'M',
                                slBufferPct: cfgForBe ? new Decimal(cfgForBe.marketableLimitBufferPct.toString()) : new Decimal(2),
                                currentOptionLtp: legLiveLtp,
                            });
                        }
                        await this.emitStateSnapshot();
                    }
                    finally {
                        for (const leg of legsToPromote) {
                            this.promotingBreakevenIds.delete(leg.id);
                        }
                    }
                }
                else {
                    await prisma.positions.update({
                        where: { id: pos.id },
                        data: { lastOptionLtp: sample.ltp.toFixed(4) },
                    });
                    if (Date.now() - this.lastPositionEmitMs >= 150) {
                        this.lastPositionEmitMs = Date.now();
                        await this.emitStateSnapshot();
                    }
                }
                if (evalRes.exitTriggered && evalRes.exitReason) {
                    const triggeredByAtm = await this.isAtmPosition(pos);
                    await auditLogger.log('WARNING', 'STOPLOSS', triggeredByAtm
                        ? `[ACC ${slot}] ${evalRes.exitReason} triggered on ATM leg ${pos.tradingSymbol}: option LTP ₹${sample.ltp.toFixed(2)} <= active SL ₹${evalRes.nextState.activeStopLoss.toFixed(2)} (exiting Account ${slot} open legs)`
                        : `[ACC ${slot}] ${evalRes.exitReason} triggered on non-ATM leg ${pos.tradingSymbol}: option LTP ₹${sample.ltp.toFixed(2)} <= active SL ₹${evalRes.nextState.activeStopLoss.toFixed(2)} (exiting this leg only)`, { accountSlot: slot, positionId: pos.id, triggeredByAtm });
                    await this.closePosition(pos.id, evalRes.exitReason, sample.ltp);
                    if (triggeredByAtm) {
                        await this.closeRemainingSiblingPositions(pos.tradingDate, pos.id, evalRes.exitReason, pos.tradingSymbol, slot);
                    }
                }
            }
        }));
    }
    /**
     * Determines whether a position is the ATM leader strike for its trading day.
     * Uses the authoritative accepted signal's `calculatedAtmStrike` (falling back to primary activePositionId).
     */
    async isAtmPosition(pos) {
        const acceptedSignal = await prisma.tradingSignals.findFirst({
            where: { tradingDate: pos.tradingDate, accepted: true },
            orderBy: { detectedAt: 'asc' },
        });
        if (acceptedSignal?.calculatedAtmStrike != null) {
            return pos.strike === acceptedSignal.calculatedAtmStrike;
        }
        const state = await prisma.strategyState.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } });
        return state?.activePositionId === pos.id;
    }
    /**
     * Immediately exits all remaining open sibling legs when the ATM strike hits Initial SL or Breakeven SL,
     * and cancels any unfilled OPEN/PENDING BUY slices for 0%-filled sibling legs so they never fill after SL hits.
     * Each sibling leg cancels its own resting MYNT SL-LMT and pending BUY slices first, then exits at live market price.
     */
    async closeRemainingSiblingPositions(tradingDate, triggeringPositionId, reason, triggeringSymbol, accountSlot) {
        const [allSiblings, config] = await Promise.all([
            prisma.positions.findMany({
                where: {
                    tradingDate,
                    isOpen: true,
                    id: { not: triggeringPositionId },
                },
            }),
            prisma.strategyConfigurations.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } }),
        ]);
        const siblings = accountSlot !== undefined
            ? allSiblings.filter((s) => (s.accountSlot ?? 1) === accountSlot)
            : allSiblings;
        for (const sib of siblings) {
            if (sib.openQuantity <= 0 || this.exitingPositionIds.has(sib.id))
                continue;
            await auditLogger.log('WARNING', 'EXIT', `[ACC ${sib.accountSlot ?? 1}] Linked exit (${reason}) for sibling leg ${sib.tradingSymbol} triggered by ${triggeringSymbol}; cancelling MYNT SL & pending BUY slices and exiting at live market price.`, { accountSlot: sib.accountSlot ?? 1, positionId: sib.id, triggeringPositionId }, tradingDate);
            await this.closePosition(sib.id, reason);
        }
        if (config) {
            await this.cancelUnfilledEntryOrdersForDate(tradingDate, config.tradingMode, triggeringSymbol, accountSlot);
        }
    }
    /**
     * Cancels any remaining unfilled ENTRY BUY orders on Zebu MYNT for the given trading date (all accounts or scoped slot).
     */
    async cancelUnfilledEntryOrdersForDate(tradingDate, tradingMode, excludeSymbol, accountSlot) {
        if (tradingMode === 'PAPER')
            return;
        const pendingEntries = await prisma.orders.findMany({
            where: {
                tradingDate,
                isSimulated: false,
                purpose: 'ENTRY',
                transactionType: 'BUY',
                status: { in: ['PENDING', 'OPEN', 'PARTIALLY_FILLED'] },
            },
            select: { accountSlot: true, exchange: true, brokerTradingSymbol: true },
        });
        const scoped = accountSlot !== undefined
            ? pendingEntries.filter((r) => (r.accountSlot ?? 1) === accountSlot)
            : pendingEntries;
        if (scoped.length === 0)
            return;
        const seen = new Set();
        for (const row of scoped) {
            if (excludeSymbol && row.brokerTradingSymbol === excludeSymbol)
                continue;
            const slot = row.accountSlot ?? 1;
            const key = `${slot}:${row.exchange}:${row.brokerTradingSymbol}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            await this.orderEngine.cancelPendingBrokerBuyOrders({
                accountSlot: slot,
                tradingMode,
                exchange: row.exchange,
                tradingSymbol: row.brokerTradingSymbol,
            });
        }
    }
    /**
     * Closes ALL open positions across all 4 accounts concurrently in parallel.
     */
    async closeAllOpenPositions(reason = 'MANUAL_CLOSE') {
        const openPositions = await prisma.positions.findMany({
            where: { isOpen: true },
            orderBy: [{ accountSlot: 'asc' }, { openedAt: 'asc' }],
        });
        if (openPositions.length === 0)
            return false;
        const bySlot = new Map();
        for (const p of openPositions) {
            const s = p.accountSlot ?? 1;
            const arr = bySlot.get(s) ?? [];
            arr.push(p);
            bySlot.set(s, arr);
        }
        const settled = await Promise.allSettled(Array.from(bySlot.values()).map(async (slotPositions) => {
            let allClosed = true;
            for (const p of slotPositions) {
                const ok = await this.closePosition(p.id, reason);
                if (!ok)
                    allClosed = false;
            }
            return allClosed;
        }));
        return settled.every((r) => r.status === 'fulfilled' && r.value);
    }
    /**
     * Closes an open strategy position with duplicate-exit protection, verified fill tracking,
     * P&L + charges calculation, and bounded incident handling on rejection.
     */
    async closePosition(positionId, reason, currentLtpOverride) {
        if (this.exitingPositionIds.has(positionId))
            return false;
        this.exitingPositionIds.add(positionId);
        try {
            const posMeta = await prisma.positions.findUnique({ where: { id: positionId }, select: { accountSlot: true } });
            const lockSlot = posMeta?.accountSlot ?? 1;
            return await this.getAccountLock(lockSlot).withLock(async () => {
                const today = getIstDateString(this.clock.now());
                const [pos, config] = await Promise.all([
                    prisma.positions.findUnique({ where: { id: positionId }, include: { contract: true } }),
                    prisma.strategyConfigurations.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } }),
                ]);
                if (!pos || !pos.isOpen || pos.openQuantity <= 0 || !config) {
                    return false;
                }
                const slot = pos.accountSlot ?? 1;
                await this.updateStatus('EXIT_ORDER_PENDING');
                const quote = await this.marketData.fetchLiveOptionQuote(pos.exchange, pos.token);
                const referenceLtp = currentLtpOverride ??
                    quote?.ltp ??
                    (pos.lastOptionLtp ? new Decimal(pos.lastOptionLtp.toString()) : new Decimal(pos.averageEntryPrice.toString()));
                const cachedContract = this.marketData.instrumentMaster
                    .getCachedContracts()
                    .find((c) => c.token === pos.token && c.exchange === pos.exchange);
                const freezeQty = cachedContract?.freezeQty && cachedContract.freezeQty >= pos.lotSize
                    ? cachedContract.freezeQty
                    : DEFAULT_BFO_SENSEX_FREEZE_QTY;
                const contract = {
                    id: pos.contractId ?? undefined,
                    underlying: 'SENSEX',
                    exchange: pos.exchange,
                    token: pos.token,
                    tradingSymbol: pos.tradingSymbol,
                    optionType: pos.optionType,
                    strike: pos.strike,
                    expiryDate: pos.expiry,
                    isWeekly: true,
                    lotSize: pos.lotSize,
                    freezeQty,
                    tickSize: pos.contract ? new Decimal(pos.contract.tickSize.toString()) : new Decimal('0.05'),
                    isEnabled: true,
                    verifiedAt: new Date(),
                };
                const purposeMap = {
                    INITIAL_STOP_LOSS: 'EXIT_INITIAL_SL',
                    BREAKEVEN_STOP_LOSS: 'EXIT_BREAKEVEN',
                    TIME_EXIT_15_15: 'EXIT_TIME_15_15',
                    MANUAL_CLOSE: 'EXIT_MANUAL',
                    EMERGENCY_CLOSE: 'EXIT_EMERGENCY',
                };
                // STEP 1 (MANDATORY BEFORE ANY EXIT — 3:15 PM, SL, BE, or Manual):
                // Cancel ALL pending/trigger-pending SELL/SL orders on Zebu MYNT for THIS account slot first and verify live netqty
                const preExit = await this.orderEngine.cancelAllBrokerStopLossOrders({
                    accountSlot: slot,
                    tradingMode: pos.tradingMode,
                    exchange: pos.exchange,
                    tradingSymbol: pos.tradingSymbol,
                });
                let totalFilledQty = 0;
                let totalWeightedExitValue = new Decimal(0);
                let lastExitStatus = 'FAILED';
                let lastExitRejection;
                let exitSlicesCount = 0;
                if (preExit.brokerNetQty !== null && preExit.brokerNetQty <= 0) {
                    // Resting MYNT SL-LMT order already triggered & closed 100% of this position on the exchange!
                    totalFilledQty = pos.openQuantity;
                    const brokerExitPrice = preExit.brokerSellAvgPrice ?? referenceLtp;
                    totalWeightedExitValue = brokerExitPrice.mul(pos.openQuantity);
                    lastExitStatus = 'COMPLETE';
                    await auditLogger.log('SUCCESS', 'EXIT', `[ACC ${slot}] MYNT exchange-side SL-LMT already closed ${pos.tradingSymbol} (broker netqty=0). Recording verified close @ ₹${brokerExitPrice.toFixed(2)} without placing duplicate SELL.`, { accountSlot: slot, positionId: pos.id, reason }, today);
                }
                else {
                    const qtyToSell = preExit.brokerNetQty !== null ? Math.min(pos.openQuantity, preExit.brokerNetQty) : pos.openQuantity;
                    // Slice SELL order quantity by exchange freeze quantity (e.g. 1,000 units for BFO SENSEX)
                    const exitSlices = qtyToSell % pos.lotSize === 0
                        ? splitByFreezeQuantity(qtyToSell, pos.lotSize, freezeQty)
                        : [qtyToSell];
                    exitSlicesCount = exitSlices.length;
                    for (let cIdx = 0; cIdx < exitSlices.length; cIdx++) {
                        const sliceQty = exitSlices[cIdx];
                        const sliceKey = exitSlices.length === 1
                            ? `EXIT_${today}_${pos.id}_${reason}_${this.exitRetryCount}`
                            : `EXIT_${today}_${pos.id}_${reason}_${this.exitRetryCount}_C${cIdx}`;
                        const sliceRes = await this.orderEngine.submitAndVerifyOrder({
                            idempotencyKey: sliceKey,
                            accountSlot: slot,
                            tradingDayId: pos.tradingDayId,
                            tradingDate: today,
                            tradingMode: pos.tradingMode,
                            contract,
                            side: 'SELL',
                            quantity: sliceQty,
                            referenceOptionLtp: referenceLtp,
                            productType: config.productType,
                            executionPolicy: config.executionOrderPolicy,
                            marketableLimitBufferPct: new Decimal(config.marketableLimitBufferPct.toString()),
                            purpose: purposeMap[reason],
                        });
                        lastExitStatus = sliceRes.status;
                        if (sliceRes.rejectionReason)
                            lastExitRejection = sliceRes.rejectionReason;
                        if (sliceRes.filledQuantity > 0 && sliceRes.averageFillPrice) {
                            totalFilledQty += sliceRes.filledQuantity;
                            totalWeightedExitValue = totalWeightedExitValue.plus(sliceRes.averageFillPrice.mul(sliceRes.filledQuantity));
                        }
                    }
                    // If part of the position had already been filled by MYNT SL before cancel, account for those units too
                    if (preExit.brokerNetQty !== null && preExit.brokerNetQty < pos.openQuantity) {
                        const alreadyExitedBySl = pos.openQuantity - preExit.brokerNetQty;
                        const slFillPrice = preExit.brokerSellAvgPrice ?? referenceLtp;
                        totalFilledQty += alreadyExitedBySl;
                        totalWeightedExitValue = totalWeightedExitValue.plus(slFillPrice.mul(alreadyExitedBySl));
                    }
                }
                const exitSlices = { length: exitSlicesCount };
                const res = {
                    filledQuantity: totalFilledQty,
                    averageFillPrice: totalFilledQty > 0 ? totalWeightedExitValue.div(totalFilledQty) : null,
                    status: lastExitStatus,
                    rejectionReason: lastExitRejection,
                };
                if (res.filledQuantity <= 0 || !res.averageFillPrice) {
                    this.exitRetryCount += 1;
                    await auditLogger.recordRiskEvent('EXIT_REJECTED', 'CRITICAL', `Exit order (${reason}) for ${pos.tradingSymbol} did not fill (status=${res.status}, reason=${res.rejectionReason ?? 'unknown'}). Position remains OPEN.`, { positionId: pos.id, retryCount: this.exitRetryCount, maxRetries: this.maxExitRetries }, today);
                    await this.updateStatus(pos.breakevenActivated ? 'BREAKEVEN_ACTIVE' : 'INITIAL_SL_ACTIVE');
                    return false;
                }
                const liveNetAfterExit = pos.tradingMode !== 'PAPER'
                    ? (await this.orderEngine.getLiveBrokerNetQty?.(pos.tradingMode, pos.exchange, pos.tradingSymbol, slot)) ?? null
                    : null;
                const remainingQty = liveNetAfterExit !== null
                    ? liveNetAfterExit
                    : Math.max(0, pos.openQuantity - res.filledQuantity);
                let entryPrice = new Decimal(pos.averageEntryPrice.toString());
                let exitPrice = res.averageFillPrice;
                let grossPnl = exitPrice.minus(entryPrice).mul(res.filledQuantity);
                let charges = new Decimal(0);
                if (remainingQty === 0) {
                    if (pos.tradingMode !== 'PAPER') {
                        const zebuFinancials = await this.orderEngine.fetchBrokerRealizedLegFinancials({
                            accountSlot: slot,
                            tradingMode: pos.tradingMode,
                            tradingDate: pos.tradingDate,
                            positionId: pos.id,
                            exchange: pos.exchange,
                            tradingSymbol: pos.tradingSymbol,
                            fallbackEntryPrice: entryPrice,
                            fallbackExitPrice: exitPrice,
                            quantity: res.filledQuantity,
                        });
                        entryPrice = zebuFinancials.entryPrice;
                        exitPrice = zebuFinancials.exitPrice;
                        grossPnl = zebuFinancials.grossPnl;
                        charges = new Decimal(0);
                    }
                    const netPnl = grossPnl.minus(charges);
                    this.exitRetryCount = 0;
                    this.marketData.removeActivePositionToken(pos.token);
                    // Check whether any sibling multi-strike leg is still open before marking strategy TRADE_CLOSED
                    const otherOpenPosition = await prisma.positions.findFirst({
                        where: { isOpen: true, id: { not: pos.id } },
                        orderBy: { openedAt: 'asc' },
                    });
                    await prisma.positions.update({
                        where: { id: pos.id },
                        data: {
                            openQuantity: 0,
                            averageEntryPrice: entryPrice.toFixed(4),
                            averageExitPrice: exitPrice.toFixed(4),
                            exitReason: reason,
                            grossPnl: grossPnl.toFixed(4),
                            estimatedCharges: charges.toFixed(4),
                            netPnl: netPnl.toFixed(4),
                            isOpen: false,
                            closedAt: this.clock.now(),
                        },
                    });
                    const allClosedToday = await prisma.positions.findMany({
                        where: { tradingDate: today, isOpen: false },
                    });
                    let aggPerfGross = grossPnl;
                    let aggPerfCharges = charges;
                    let aggPerfNet = netPnl;
                    let aggTradesCount = 1;
                    let aggWinCount = netPnl.gt(0) ? 1 : 0;
                    let aggLossCount = netPnl.lte(0) ? 1 : 0;
                    if (allClosedToday.length > 0) {
                        aggPerfGross = new Decimal(0);
                        aggPerfCharges = new Decimal(0);
                        aggPerfNet = new Decimal(0);
                        aggTradesCount = allClosedToday.length;
                        aggWinCount = 0;
                        aggLossCount = 0;
                        for (const closedLeg of allClosedToday) {
                            const g = new Decimal(closedLeg.grossPnl?.toString() ?? '0');
                            const c = new Decimal(closedLeg.estimatedCharges?.toString() ?? '0');
                            const n = new Decimal(closedLeg.netPnl?.toString() ?? '0');
                            aggPerfGross = aggPerfGross.plus(g);
                            aggPerfCharges = aggPerfCharges.plus(c);
                            aggPerfNet = aggPerfNet.plus(n);
                            if (n.gt(0))
                                aggWinCount += 1;
                            else
                                aggLossCount += 1;
                        }
                    }
                    await prisma.$transaction([
                        prisma.strategyState.update({
                            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                            data: otherOpenPosition
                                ? {
                                    activePositionId: otherOpenPosition.id,
                                    status: otherOpenPosition.breakevenActivated ? 'BREAKEVEN_ACTIVE' : 'INITIAL_SL_ACTIVE',
                                }
                                : {
                                    activePositionId: null,
                                    status: 'TRADE_CLOSED',
                                },
                        }),
                        prisma.dailyPerformance.upsert({
                            where: { tradingDate: today },
                            create: {
                                tradingDayId: pos.tradingDayId,
                                tradingDate: today,
                                tradingMode: pos.tradingMode,
                                isSimulated: pos.isSimulated,
                                totalTrades: aggTradesCount,
                                winningTrades: aggWinCount,
                                losingTrades: aggLossCount,
                                grossPnl: aggPerfGross.toFixed(4),
                                totalCharges: aggPerfCharges.toFixed(4),
                                netPnl: aggPerfNet.toFixed(4),
                            },
                            update: {
                                totalTrades: aggTradesCount,
                                winningTrades: aggWinCount,
                                losingTrades: aggLossCount,
                                grossPnl: aggPerfGross.toFixed(4),
                                totalCharges: aggPerfCharges.toFixed(4),
                                netPnl: aggPerfNet.toFixed(4),
                            },
                        }),
                    ]);
                    await this.calendarService.recordTradeClosed({
                        tradingDate: pos.tradingDate,
                        tradingDayId: pos.tradingDayId,
                        signalDirection: pos.optionType,
                        quantity: res.filledQuantity,
                        entryPrice,
                        exitPrice,
                        exitTimestamp: this.clock.now(),
                        exitReason: reason,
                        finalStopLoss: new Decimal(pos.activeStopLoss.toString()),
                        isSimulated: pos.isSimulated,
                        grossPnlOverride: grossPnl,
                        actualChargesTotal: charges,
                    });
                    await auditLogger.log('SUCCESS', 'EXIT', `Position closed (${reason}): ${pos.tradingSymbol} qty=${res.filledQuantity} (${exitSlices.length} slice(s)) @ ₹${exitPrice.toFixed(2)} | Realized P&L=₹${netPnl.toFixed(2)}`, { positionId: pos.id, slices: exitSlices.length }, today);
                    await this.emitStateSnapshot();
                    return true;
                }
                else {
                    // Partial exit fill — increment retry counter so next exit attempt uses fresh idempotency keys!
                    this.exitRetryCount += 1;
                    await prisma.positions.update({
                        where: { id: pos.id },
                        data: { openQuantity: remainingQty },
                    });
                    await auditLogger.recordRiskEvent('PARTIAL_EXIT_FILL', 'WARNING', `Exit order partially filled (${res.filledQuantity}/${pos.openQuantity}). Remaining open qty=${remainingQty}.`, { positionId: pos.id }, today);
                    await this.emitStateSnapshot();
                    return false;
                }
            });
        }
        finally {
            this.exitingPositionIds.delete(positionId);
        }
    }
    async emergencyStop() {
        await prisma.$transaction([
            prisma.strategyConfigurations.updateMany({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: { emergencyStopActive: true, newEntriesEnabled: false },
            }),
            prisma.strategyState.updateMany({
                where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                data: { status: 'EMERGENCY_STOP' },
            }),
        ]);
        await auditLogger.recordRiskEvent('EMERGENCY_STOP', 'CRITICAL', 'Global EMERGENCY STOP activated. New entries halted immediately. Existing open positions remain monitored unless explicitly closed.');
        await this.emitStateSnapshot();
    }
    async updateStatus(status) {
        await prisma.strategyState.updateMany({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            data: { status, lastHeartbeatAt: this.clock.now() },
        });
        await this.emitStateSnapshot();
    }
    async getSnapshot() {
        const now = this.clock.now();
        const today = getIstDateString(now);
        const { config, tradingDay } = await this.ensureConfigAndTodayState();
        const [state, perf, openPositions] = await Promise.all([
            prisma.strategyState.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } }),
            prisma.dailyPerformance.findUnique({ where: { tradingDate: today } }),
            prisma.positions.findMany({ where: { isOpen: true }, orderBy: [{ accountSlot: 'asc' }, { openedAt: 'asc' }, { strike: 'desc' }] }),
        ]);
        const activePositions = openPositions.map((pos) => {
            const liveQuote = this.marketData.getOptionQuoteByToken(pos.token);
            const ltp = liveQuote?.ltp ?? (pos.lastOptionLtp ? new Decimal(pos.lastOptionLtp.toString()) : null);
            const entry = new Decimal(pos.averageEntryPrice.toString());
            const unrealized = ltp ? ltp.minus(entry).mul(pos.openQuantity).toFixed(2) : null;
            return {
                id: pos.id,
                accountSlot: pos.accountSlot ?? 1,
                accountClientId: pos.accountClientId ?? null,
                tradingSymbol: pos.tradingSymbol,
                exchange: pos.exchange,
                token: pos.token,
                optionType: pos.optionType,
                strike: pos.strike,
                expiry: pos.expiry,
                lotSize: pos.lotSize,
                lots: pos.lots,
                openQuantity: pos.openQuantity,
                averageEntryPrice: entry.toFixed(2),
                currentOptionLtp: ltp ? ltp.toFixed(2) : null,
                initialStopLoss: new Decimal(pos.initialStopLoss.toString()).toFixed(2),
                activeStopLoss: new Decimal(pos.activeStopLoss.toString()).toFixed(2),
                breakevenTriggerPrice: new Decimal(pos.breakevenTriggerPrice.toString()).toFixed(2),
                breakevenActivated: pos.breakevenActivated,
                unrealizedPnl: unrealized,
                isSimulated: pos.isSimulated,
            };
        });
        const activePosition = (state?.activePositionId ? activePositions.find((p) => p.id === state.activePositionId) : null) ??
            activePositions[0] ??
            null;
        let pendingManualSignal = null;
        if (config.tradingMode === 'LIVE_MANUAL' && state?.activeSignalId && !activePosition) {
            const sig = await prisma.tradingSignals.findUnique({
                where: { id: state.activeSignalId },
                include: { selectedContract: true },
            });
            if (sig && sig.accepted && !sig.approvedByUser) {
                pendingManualSignal = {
                    id: sig.id,
                    signalType: sig.signalType,
                    atmStrike: sig.calculatedAtmStrike,
                    tradingSymbol: sig.selectedContract?.tradingSymbol ?? null,
                    candleCloseSynthetic: new Decimal(sig.candleCloseSynthetic.toString()).toFixed(2),
                    detectedAt: sig.detectedAt.toISOString(),
                };
            }
        }
        return {
            tradingDate: today,
            serverTimeIst: formatIstIso(now),
            status: state?.status ?? 'WAITING_FOR_MARKET_OPEN',
            tradingMode: config.tradingMode,
            dailyLocked: state?.dailyLocked ?? false,
            reconciliationRequired: state?.reconciliationRequired ?? false,
            reconciliationMessage: state?.reconciliationMessage ?? null,
            emergencyStopActive: config.emergencyStopActive,
            newEntriesEnabled: config.newEntriesEnabled,
            dayOpenSynthetic: tradingDay.dayOpenSynthetic ? new Decimal(tradingDay.dayOpenSynthetic.toString()).toFixed(2) : null,
            dayOpenActualIndex: tradingDay.dayOpenActualIndex ? new Decimal(tradingDay.dayOpenActualIndex.toString()).toFixed(2) : null,
            ceTrigger: tradingDay.ceTrigger ? new Decimal(tradingDay.ceTrigger.toString()).toFixed(2) : null,
            peTrigger: tradingDay.peTrigger ? new Decimal(tradingDay.peTrigger.toString()).toFixed(2) : null,
            parityStrike: tradingDay.parityStrike,
            parityExpiry: tradingDay.parityExpiry,
            pendingManualSignal,
            activePosition,
            activePositions,
            realizedDailyPnl: perf ? new Decimal(perf.netPnl.toString()).toFixed(2) : '0.00',
        };
    }
    async emitStateSnapshot() {
        try {
            const snapshot = await this.getSnapshot();
            this.emit('state_update', snapshot);
        }
        catch {
            // ignore
        }
    }
}
//# sourceMappingURL=sensexEngine.js.map