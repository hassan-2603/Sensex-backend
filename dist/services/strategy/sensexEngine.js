import { EventEmitter } from 'events';
import { env } from '../../config/env.js';
import { prisma } from '../../db/prisma.js';
import { Decimal, estimateOptionsCharges, roundToTickSize } from '../../utils/decimal.js';
import { formatIstIso, getIstDateString, getIstParts, isAfterSignalWindow, isAtOrAfterFinalExitTime, isBeforeMarketOpen, isExchangeTradingDay, MARKET_OPEN_MIN, systemClock, } from '../../utils/time.js';
import { auditLogger } from '../audit/auditLogger.js';
import { ExecutionLock } from '../execution/executionLock.js';
import { evaluateEntryRisk } from '../execution/riskManager.js';
import { validateOptionContract } from '../market/instrumentMaster.js';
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
    lock = new ExecutionLock();
    loopTimer = null;
    reconcileTimer = null;
    lastEvaluatedCandleMs = null;
    exitInProgress = false;
    exitRetryCount = 0;
    maxExitRetries = 5;
    startedAt = Date.now();
    constructor(zebuAccount, marketData, orderEngine, reconciliation, capitalService, calendarService, clock = systemClock) {
        super();
        this.zebuAccount = zebuAccount;
        this.marketData = marketData;
        this.orderEngine = orderEngine;
        this.reconciliation = reconciliation;
        this.capitalService = capitalService;
        this.calendarService = calendarService;
        this.clock = clock;
        this.wireMarketEvents();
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
        // Restore broker session and reconcile before enabling monitoring
        await this.zebuAccount.restoreOrReauthenticate();
        const recon = await this.reconciliation.reconcile(getIstDateString(this.clock.now()));
        if (recon.restoredPositionId) {
            const pos = await prisma.positions.findUnique({ where: { id: recon.restoredPositionId } });
            if (pos && pos.isOpen) {
                this.marketData.setActivePositionToken(pos.token);
                await auditLogger.log('INFO', 'SYSTEM', `Restored open position ${pos.tradingSymbol} qty=${pos.openQuantity}, activeSL=₹${pos.activeStopLoss.toString()}, breakeven=${pos.breakevenActivated}`);
            }
        }
        if (!this.loopTimer) {
            this.loopTimer = setInterval(() => {
                void this.tickClockLoop();
            }, 1000);
        }
        if (!this.reconcileTimer) {
            this.reconcileTimer = setInterval(() => {
                void this.reconciliation.reconcile(getIstDateString(this.clock.now()));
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
     * 1-second authoritative IST worker loop:
     * - Flushes completed 1-minute candles on minute rollover
     * - Captures 09:15 synthetic opening reference
     * - Marks NO_TRADE_TODAY after 12:00 if no signal occurred
     * - Triggers mandatory 15:15 IST exit for any remaining open position
     * - Updates SystemHealth heartbeat
     */
    async tickClockLoop() {
        const now = this.clock.now();
        const today = getIstDateString(now);
        const ist = getIstParts(now);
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
        try {
            await prisma.systemHealth.upsert({
                where: { id: 'PRIMARY' },
                create: {
                    id: 'PRIMARY',
                    brokerConnected: Boolean(this.zebuAccount.getActiveSession()),
                    marketWsConnected: wsStatus.connected,
                    marketFeedStale: wsStatus.stale,
                    reconciliationHealthy: !state.reconciliationRequired,
                    serverTimeIst: formatIstIso(now),
                    lastMarketTickAt: wsStatus.lastMarketTickAt ? new Date(wsStatus.lastMarketTickAt) : null,
                    uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
                },
                update: {
                    brokerConnected: Boolean(this.zebuAccount.getActiveSession()),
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
        // 1. Capture 09:15 validated synthetic SENSEX opening reference
        if (!tradingDay.dayOpenSynthetic && ist.minutesSinceMidnight >= MARKET_OPEN_MIN) {
            const parity = this.marketData.getLatestParity();
            if (parity?.valid && parity.syntheticSensex) {
                const triggers = computeTriggerLevels(parity.syntheticSensex);
                const sensexSnap = this.marketData.getLiveSensexSnapshot();
                await prisma.tradingDays.update({
                    where: { id: tradingDay.id },
                    data: {
                        dayOpenSynthetic: triggers.dayOpenSynthetic.toFixed(4),
                        dayOpenActualIndex: sensexSnap.ltp ? new Decimal(sensexSnap.ltp).toFixed(4) : null,
                        ceTrigger: triggers.ceTrigger.toFixed(4),
                        peTrigger: triggers.peTrigger.toFixed(4),
                        parityStrike: parity.strike ?? null,
                        parityExpiry: parity.expiry ?? null,
                    },
                });
                await auditLogger.log('SUCCESS', 'SIGNAL', `Captured 09:15 Synthetic SENSEX Day Open=${triggers.dayOpenSynthetic.toFixed(2)} | CE Trigger=${triggers.ceTrigger.toFixed(2)} | PE Trigger=${triggers.peTrigger.toFixed(2)}`, { strike: parity.strike, expiry: parity.expiry }, today);
                if (state.status === 'WAITING_FOR_MARKET_OPEN') {
                    await this.updateStatus('WAITING_FOR_SIGNAL');
                }
            }
        }
        // 2. Mandatory 15:15 IST Final Exit for any open strategy position
        if (isAtOrAfterFinalExitTime(now) && state.activePositionId && !this.exitInProgress) {
            const pos = await prisma.positions.findUnique({ where: { id: state.activePositionId } });
            if (pos && pos.isOpen && pos.openQuantity > 0) {
                await auditLogger.log('WARNING', 'EXIT', `15:15 IST reached; triggering mandatory TIME_EXIT_15_15 for ${pos.tradingSymbol}`, undefined, today);
                await this.closePosition(pos.id, 'TIME_EXIT_15_15');
            }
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
     * Executes the option BUY order for an accepted signal (or approved LIVE_MANUAL signal).
     */
    async executeEntryForSignal(signalId, contractOverride) {
        await this.lock.withLock(async () => {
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
            const optionQuote = this.marketData.getOptionQuoteByToken(contract.token);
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
            // FINAL PRE-ORDER CAPITAL ALLOCATION VALIDATION (refreshes funds, recalculates lots & charges)
            const allocation = await this.capitalService.evaluateForOrderOrPreview({
                optionPremium: optionQuote.ltp,
                lotSize: contract.lotSize,
                tickSize: contract.tickSize,
                persistAudit: true,
                tradingDate: today,
            });
            if (!allocation.allowed || allocation.approvedLots <= 0 || allocation.approvedQuantity <= 0) {
                const blockReason = allocation.rejectionReason ?? 'Capital allocation validation failed.';
                await auditLogger.recordRiskEvent('CAPITAL_ALLOCATION_BLOCKED', 'CRITICAL', blockReason, {
                    signalId,
                    allocationMode: allocation.allocationMode,
                    validationStatus: allocation.validationStatus,
                    requestedLots: allocation.requestedLots,
                    allocatedCapital: allocation.allocatedCapital.toFixed(2),
                }, today);
                await this.calendarService.recordNoTradeOrBlockedDay({
                    tradingDate: today,
                    strategyStatus: 'DAILY_TRADE_LIMIT_REACHED',
                    tradeStatus: 'BLOCKED',
                    reason: blockReason,
                    signalDirection: signal.signalType,
                });
                await this.updateStatus('DAILY_TRADE_LIMIT_REACHED');
                return;
            }
            const session = this.zebuAccount.getActiveSession();
            const wsStatus = this.marketData.getMarketStatus();
            const dailyPerf = await prisma.dailyPerformance.findUnique({ where: { tradingDate: today } });
            const realizedDailyPnl = dailyPerf ? new Decimal(dailyPerf.netPnl.toString()) : new Decimal(0);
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
                dailyLocked: false, // signal was already locked for today above
                reconciliationRequired: state.reconciliationRequired,
                hasOpenPositionOrPendingOrder: Boolean(state.activePositionId),
                availableMargin: session?.availableMargin ?? null,
                realizedDailyPnl,
            });
            if (!risk.allowed) {
                const blockReason = `Entry order blocked by risk manager: ${risk.reasons.join(' | ')}`;
                await auditLogger.recordRiskEvent('ENTRY_RISK_BLOCKED', 'WARNING', blockReason, { signalId, contract: contract.tradingSymbol }, today);
                await this.calendarService.recordNoTradeOrBlockedDay({
                    tradingDate: today,
                    strategyStatus: 'DAILY_TRADE_LIMIT_REACHED',
                    tradeStatus: 'BLOCKED',
                    reason: blockReason,
                    signalDirection: signal.signalType,
                });
                await this.updateStatus('DAILY_TRADE_LIMIT_REACHED');
                return;
            }
            await this.updateStatus('ENTRY_ORDER_PENDING');
            // Hard per-unit limit price ceiling guaranteeing total debit + charges <= effectiveSpendingCeiling
            const maxBudgetForUnits = allocation.effectiveSpendingCeiling.minus(allocation.estimatedCharges);
            const maxAcceptableUnitPrice = roundToTickSize(maxBudgetForUnits.div(risk.orderQuantity), contract.tickSize, 'DOWN');
            const result = await this.orderEngine.submitAndVerifyOrder({
                idempotencyKey: `ENTRY_${today}_${signalId}`,
                tradingDayId: tradingDay.id,
                tradingDate: today,
                signalId,
                tradingMode: config.tradingMode,
                contract,
                side: 'BUY',
                quantity: risk.orderQuantity,
                referenceOptionLtp: optionQuote.ltp,
                maxAcceptableUnitPrice,
                productType: config.productType,
                executionPolicy: config.executionOrderPolicy,
                marketableLimitBufferPct: new Decimal(config.marketableLimitBufferPct.toString()),
                purpose: 'ENTRY',
            });
            if (result.filledQuantity > 0 && result.averageFillPrice) {
                // Compute exact 50% SL and 30% breakeven from ACTUAL weighted-average filled premium
                const slState = computeInitialStopLossState(result.averageFillPrice);
                const position = await prisma.positions.create({
                    data: {
                        tradingDayId: tradingDay.id,
                        tradingDate: today,
                        contractId: contract.id ?? null,
                        tradingMode: config.tradingMode,
                        isSimulated: result.isSimulated,
                        exchange: contract.exchange,
                        token: contract.token,
                        tradingSymbol: contract.tradingSymbol,
                        optionType: contract.optionType,
                        strike: contract.strike,
                        expiry: contract.expiryDate,
                        lotSize: contract.lotSize,
                        lots: Math.ceil(result.filledQuantity / contract.lotSize),
                        openQuantity: result.filledQuantity,
                        totalEntryQuantity: result.filledQuantity,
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
                await prisma.strategyState.update({
                    where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                    data: {
                        activePositionId: position.id,
                        status: 'INITIAL_SL_ACTIVE',
                    },
                });
                const actualCommitted = slState.entryPrice.mul(result.filledQuantity).plus(allocation.estimatedCharges);
                await this.capitalService.recordActualCapitalCommitted(today, actualCommitted);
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
                    orderId: result.internalOrderId,
                    brokerOrderId: result.brokerOrderId,
                    requestedLots: allocation.approvedLots,
                    requestedQuantity: risk.orderQuantity,
                    filledLots: Math.floor(result.filledQuantity / contract.lotSize),
                    filledQuantity: result.filledQuantity,
                    entryPremium: optionQuote.ltp,
                    averageEntryPrice: slState.entryPrice,
                    entryTimestamp: this.clock.now(),
                    initialStopLoss: slState.initialStopLoss,
                    breakevenPrice: slState.breakevenTriggerPrice,
                });
                await auditLogger.log('SUCCESS', 'STOPLOSS', `Position opened: ${contract.tradingSymbol} qty=${result.filledQuantity} @ ₹${slState.entryPrice.toFixed(2)} | Initial SL=₹${slState.initialStopLoss.toFixed(2)} | BE Trigger=₹${slState.breakevenTriggerPrice.toFixed(2)}`, { positionId: position.id, partialFill: result.pendingQuantity > 0 }, today);
            }
            else {
                await this.calendarService.recordNoTradeOrBlockedDay({
                    tradingDate: today,
                    strategyStatus: 'DAILY_TRADE_LIMIT_REACHED',
                    tradeStatus: 'BLOCKED',
                    reason: result.rejectionReason ?? `Entry order did not fill (status=${result.status})`,
                    signalDirection: signal.signalType,
                });
                await this.updateStatus('DAILY_TRADE_LIMIT_REACHED');
            }
            await this.emitStateSnapshot();
        });
    }
    /**
     * Monitors actual option premium ticks continuously for 50% SL and 30% breakeven protection.
     * Never uses SENSEX index price for stop-loss decisions.
     */
    async onActivePositionOptionTick(sample) {
        if (this.exitInProgress)
            return;
        const state = await prisma.strategyState.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } });
        if (!state?.activePositionId)
            return;
        const pos = await prisma.positions.findUnique({ where: { id: state.activePositionId } });
        if (!pos || !pos.isOpen || pos.token !== sample.token)
            return;
        const slState = {
            entryPrice: new Decimal(pos.averageEntryPrice.toString()),
            initialStopLoss: new Decimal(pos.initialStopLoss.toString()),
            activeStopLoss: new Decimal(pos.activeStopLoss.toString()),
            breakevenTriggerPrice: new Decimal(pos.breakevenTriggerPrice.toString()),
            breakevenActivated: pos.breakevenActivated,
        };
        const evalRes = evaluateOptionPremiumTick(slState, sample.ltp);
        if (evalRes.breakevenJustActivated) {
            await prisma.$transaction([
                prisma.positions.update({
                    where: { id: pos.id },
                    data: {
                        activeStopLoss: evalRes.nextState.activeStopLoss.toFixed(4),
                        breakevenActivated: true,
                        breakevenActivatedAt: this.clock.now(),
                        lastOptionLtp: sample.ltp.toFixed(4),
                    },
                }),
                prisma.strategyState.update({
                    where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                    data: { status: 'BREAKEVEN_ACTIVE' },
                }),
            ]);
            await this.calendarService.recordBreakevenActivated(pos.tradingDate, evalRes.nextState.activeStopLoss, this.clock.now());
            await auditLogger.log('SUCCESS', 'BREAKEVEN', `Breakeven activated for ${pos.tradingSymbol}: LTP ₹${sample.ltp.toFixed(2)} >= ₹${slState.breakevenTriggerPrice.toFixed(2)}. SL moved to Entry ₹${evalRes.nextState.activeStopLoss.toFixed(2)}`, { positionId: pos.id });
            await this.emitStateSnapshot();
        }
        else {
            await prisma.positions.update({
                where: { id: pos.id },
                data: { lastOptionLtp: sample.ltp.toFixed(4) },
            });
        }
        if (evalRes.exitTriggered && evalRes.exitReason) {
            await auditLogger.log('WARNING', 'STOPLOSS', `${evalRes.exitReason} triggered for ${pos.tradingSymbol}: option LTP ₹${sample.ltp.toFixed(2)} <= active SL ₹${evalRes.nextState.activeStopLoss.toFixed(2)}`, { positionId: pos.id });
            await this.closePosition(pos.id, evalRes.exitReason, sample.ltp);
        }
    }
    /**
     * Closes an open strategy position with duplicate-exit protection, verified fill tracking,
     * P&L + charges calculation, and bounded incident handling on rejection.
     */
    async closePosition(positionId, reason, currentLtpOverride) {
        if (this.exitInProgress)
            return false;
        this.exitInProgress = true;
        try {
            return await this.lock.withLock(async () => {
                const today = getIstDateString(this.clock.now());
                const [pos, config] = await Promise.all([
                    prisma.positions.findUnique({ where: { id: positionId }, include: { contract: true } }),
                    prisma.strategyConfigurations.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } }),
                ]);
                if (!pos || !pos.isOpen || pos.openQuantity <= 0 || !config) {
                    return false;
                }
                await this.updateStatus('EXIT_ORDER_PENDING');
                const quote = this.marketData.getOptionQuoteByToken(pos.token);
                const referenceLtp = currentLtpOverride ??
                    quote?.ltp ??
                    (pos.lastOptionLtp ? new Decimal(pos.lastOptionLtp.toString()) : new Decimal(pos.averageEntryPrice.toString()));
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
                const res = await this.orderEngine.submitAndVerifyOrder({
                    idempotencyKey: `EXIT_${today}_${pos.id}_${reason}_${this.exitRetryCount}`,
                    tradingDayId: pos.tradingDayId,
                    tradingDate: today,
                    tradingMode: pos.tradingMode,
                    contract,
                    side: 'SELL',
                    quantity: pos.openQuantity,
                    referenceOptionLtp: referenceLtp,
                    productType: config.productType,
                    executionPolicy: config.executionOrderPolicy,
                    marketableLimitBufferPct: new Decimal(config.marketableLimitBufferPct.toString()),
                    purpose: purposeMap[reason],
                });
                if (res.filledQuantity <= 0 || !res.averageFillPrice) {
                    this.exitRetryCount += 1;
                    await auditLogger.recordRiskEvent('EXIT_REJECTED', 'CRITICAL', `Exit order (${reason}) for ${pos.tradingSymbol} did not fill (status=${res.status}, reason=${res.rejectionReason ?? 'unknown'}). Position remains OPEN.`, { positionId: pos.id, retryCount: this.exitRetryCount, maxRetries: this.maxExitRetries }, today);
                    await this.updateStatus(pos.breakevenActivated ? 'BREAKEVEN_ACTIVE' : 'INITIAL_SL_ACTIVE');
                    return false;
                }
                const remainingQty = Math.max(0, pos.openQuantity - res.filledQuantity);
                const entryPrice = new Decimal(pos.averageEntryPrice.toString());
                const exitPrice = res.averageFillPrice;
                const grossPnl = exitPrice.minus(entryPrice).mul(res.filledQuantity);
                const charges = estimateOptionsCharges({
                    buyPrice: entryPrice,
                    sellPrice: exitPrice,
                    quantity: res.filledQuantity,
                });
                const netPnl = grossPnl.minus(charges);
                if (remainingQty === 0) {
                    this.exitRetryCount = 0;
                    this.marketData.setActivePositionToken(null);
                    await prisma.$transaction([
                        prisma.positions.update({
                            where: { id: pos.id },
                            data: {
                                openQuantity: 0,
                                averageExitPrice: exitPrice.toFixed(4),
                                exitReason: reason,
                                grossPnl: grossPnl.toFixed(4),
                                estimatedCharges: charges.toFixed(4),
                                netPnl: netPnl.toFixed(4),
                                isOpen: false,
                                closedAt: this.clock.now(),
                            },
                        }),
                        prisma.strategyState.update({
                            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                            data: {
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
                                totalTrades: 1,
                                winningTrades: netPnl.gt(0) ? 1 : 0,
                                losingTrades: netPnl.lte(0) ? 1 : 0,
                                grossPnl: grossPnl.toFixed(4),
                                totalCharges: charges.toFixed(4),
                                netPnl: netPnl.toFixed(4),
                            },
                            update: {
                                totalTrades: { increment: 1 },
                                winningTrades: { increment: netPnl.gt(0) ? 1 : 0 },
                                losingTrades: { increment: netPnl.lte(0) ? 1 : 0 },
                                grossPnl: { increment: Number(grossPnl.toFixed(4)) },
                                totalCharges: { increment: Number(charges.toFixed(4)) },
                                netPnl: { increment: Number(netPnl.toFixed(4)) },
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
                    });
                    await auditLogger.log('SUCCESS', 'EXIT', `Position closed (${reason}): ${pos.tradingSymbol} qty=${res.filledQuantity} @ ₹${exitPrice.toFixed(2)} | Gross=₹${grossPnl.toFixed(2)}, Charges=₹${charges.toFixed(2)}, Net=₹${netPnl.toFixed(2)}`, { positionId: pos.id }, today);
                    await this.emitStateSnapshot();
                    return true;
                }
                else {
                    // Partial exit fill — keep position open for remaining quantity!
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
            this.exitInProgress = false;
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
        const [state, perf] = await Promise.all([
            prisma.strategyState.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } }),
            prisma.dailyPerformance.findUnique({ where: { tradingDate: today } }),
        ]);
        let activePosition = null;
        if (state?.activePositionId) {
            const pos = await prisma.positions.findUnique({ where: { id: state.activePositionId } });
            if (pos && pos.isOpen) {
                const liveQuote = this.marketData.getOptionQuoteByToken(pos.token);
                const ltp = liveQuote?.ltp ?? (pos.lastOptionLtp ? new Decimal(pos.lastOptionLtp.toString()) : null);
                const entry = new Decimal(pos.averageEntryPrice.toString());
                const unrealized = ltp ? ltp.minus(entry).mul(pos.openQuantity).toFixed(2) : null;
                activePosition = {
                    id: pos.id,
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
            }
        }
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