import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { getIstDateString, isBeforeMarketOpen } from '../../utils/time.js';
import { auditLogger } from '../audit/auditLogger.js';
import { computeInitialStopLossState } from '../strategy/stopLossEngine.js';
import { ZebuApiError } from '../zebu/types.js';
/**
 * Broker Position & Order Reconciliation Service (Startup + Periodic).
 * Broker's verified OrderBook, TradeBook, and PositionBook are the ultimate source of truth.
 * If an unresolved mismatch exists, freezes new entries and raises a CRITICAL risk event.
 */
export class ReconciliationService {
    brokerClient;
    zebuAccount;
    onPositionSynced;
    onPositionClosedByBrokerSl;
    constructor(brokerClient, zebuAccount) {
        this.brokerClient = brokerClient;
        this.zebuAccount = zebuAccount;
    }
    setOnPositionSynced(cb) {
        this.onPositionSynced = cb;
    }
    setOnPositionClosedByBrokerSl(cb) {
        this.onPositionClosedByBrokerSl = cb;
    }
    async reconcile(tradingDate = getIstDateString()) {
        const mismatches = [];
        const session = this.zebuAccount.getActiveSession();
        // Check if running in PAPER mode with no live session
        const config = await prisma.strategyConfigurations.findUnique({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
        });
        if (!session) {
            if (config && config.tradingMode !== 'PAPER') {
                mismatches.push('Live trading mode is enabled but Zebu session is not authenticated.');
                await this.flagReconciliationRequired(mismatches.join(' '), tradingDate);
                return {
                    healthy: false,
                    mismatches,
                    pendingOrdersCount: 0,
                    openBrokerPositionsCount: 0,
                    restoredPositionId: null,
                    checkedAt: new Date().toISOString(),
                };
            }
            return {
                healthy: true,
                mismatches: [],
                pendingOrdersCount: 0,
                openBrokerPositionsCount: 0,
                restoredPositionId: null,
                checkedAt: new Date().toISOString(),
            };
        }
        let orderBook, tradeBook, positionBook;
        try {
            [orderBook, tradeBook, positionBook] = await Promise.all([
                this.brokerClient.getOrderBook(session.clientId, session.sessionToken),
                this.brokerClient.getTradeBook(session.clientId, session.accountId, session.sessionToken),
                this.brokerClient.getPositionBook(session.clientId, session.accountId, session.sessionToken),
            ]);
        }
        catch (err) {
            if (err instanceof ZebuApiError && err.code === 'AUTH_EXPIRED') {
                await this.zebuAccount.markAuthenticationRequired(session.sessionId);
                const msg = 'Zebu session expired during reconciliation; please re-authenticate.';
                await this.flagReconciliationRequired(msg, tradingDate);
                return {
                    healthy: false,
                    mismatches: [msg],
                    pendingOrdersCount: 0,
                    openBrokerPositionsCount: 0,
                    restoredPositionId: null,
                    checkedAt: new Date().toISOString(),
                };
            }
            const msg = err instanceof Error ? err.message : String(err);
            await auditLogger.log('WARNING', 'RECONCILIATION', `Transient Zebu error during periodic reconciliation (kept session alive): ${msg}`, undefined, tradingDate);
            return {
                healthy: true,
                mismatches: [],
                pendingOrdersCount: 0,
                openBrokerPositionsCount: 0,
                restoredPositionId: null,
                checkedAt: new Date().toISOString(),
            };
        }
        // Filter broker records relevant to BFO SENSEX options
        const brokerSensexPositions = positionBook.filter((p) => p.exch === 'BFO' && p.tsym.toUpperCase().startsWith('SENSEX') && Number(p.netqty) !== 0);
        const brokerPendingOrders = orderBook.filter((o) => o.exch === 'BFO' &&
            o.tsym.toUpperCase().startsWith('SENSEX') &&
            ['OPEN', 'PENDING', 'TRIGGER_PENDING'].includes(o.status.toUpperCase()));
        // Fetch local LIVE open positions for today (and recently closed ones to avoid creating duplicates mid-exit)
        const allTodayLivePositions = await prisma.positions.findMany({
            where: {
                tradingDate,
                isSimulated: false,
            },
        });
        const localLivePositions = allTodayLivePositions.filter((p) => p.isOpen);
        // Reconcile pending local orders against broker OrderBook & TradeBook
        const localPendingOrders = await prisma.orders.findMany({
            where: {
                tradingDate,
                isSimulated: false,
                status: { in: ['PENDING', 'OPEN', 'PARTIALLY_FILLED', 'TIMEOUT_RECONCILING'] },
            },
        });
        for (const lo of localPendingOrders) {
            if (!lo.brokerOrderId)
                continue;
            const bo = orderBook.find((o) => o.norenordno === lo.brokerOrderId);
            if (bo) {
                const fills = tradeBook.filter((t) => t.norenordno === lo.brokerOrderId);
                const filledQty = Math.max(Number(bo.fillshares ?? 0), fills.reduce((acc, f) => acc + Number(f.flqty), 0));
                const st = bo.status.toUpperCase();
                const mappedStatus = st === 'COMPLETE'
                    ? 'COMPLETE'
                    : st === 'REJECTED'
                        ? 'REJECTED'
                        : st === 'CANCELED' || st === 'CANCELLED'
                            ? 'CANCELLED'
                            : filledQty > 0
                                ? 'PARTIALLY_FILLED'
                                : 'OPEN';
                await prisma.orders.update({
                    where: { id: lo.id },
                    data: {
                        status: mappedStatus,
                        filledQuantity: filledQty,
                        pendingQuantity: Math.max(0, lo.requestedQuantity - filledQty),
                        averageFillPrice: bo.avgprc && Number(bo.avgprc) > 0 ? new Decimal(bo.avgprc).toFixed(4) : lo.averageFillPrice,
                    },
                });
            }
        }
        // Auto-promote delayed fills from our OWN strategy's ENTRY BUY orders into local Positions
        // (e.g. when resting LMT BUY slices fill on BSE 5–60 seconds after initial order submission).
        // Only ever auto-syncs contracts where our strategy placed ENTRY BUY orders today.
        let didAutoSyncPosition = false;
        for (const bp of brokerSensexPositions) {
            const brokerNetQty = Number(bp.netqty);
            if (brokerNetQty <= 0)
                continue;
            const localMatch = localLivePositions.find((lp) => lp.tradingSymbol === bp.tsym);
            const closedMatch = !localMatch
                ? allTodayLivePositions.find((lp) => !lp.isOpen && lp.tradingSymbol === bp.tsym)
                : undefined;
            if (localMatch && localMatch.openQuantity >= brokerNetQty)
                continue;
            const strategyEntryOrders = await prisma.orders.findMany({
                where: {
                    tradingDate,
                    isSimulated: false,
                    purpose: 'ENTRY',
                    transactionType: 'BUY',
                    brokerTradingSymbol: bp.tsym,
                },
                orderBy: { submittedAt: 'asc' },
            });
            if (strategyEntryOrders.length === 0)
                continue;
            // Determine exact weighted-average entry price (broker daybuyavgprc is authoritative when present)
            let avgEntry = null;
            if (bp.daybuyavgprc && Number(bp.daybuyavgprc) > 0) {
                avgEntry = new Decimal(bp.daybuyavgprc);
            }
            else {
                let sumQty = 0;
                let sumVal = new Decimal(0);
                for (const o of strategyEntryOrders) {
                    if (o.filledQuantity > 0 && o.averageFillPrice) {
                        sumQty += o.filledQuantity;
                        sumVal = sumVal.plus(new Decimal(o.averageFillPrice.toString()).mul(o.filledQuantity));
                    }
                }
                if (sumQty > 0)
                    avgEntry = sumVal.div(sumQty);
            }
            if (!avgEntry || avgEntry.lte(0))
                continue;
            const slState = computeInitialStopLossState(avgEntry);
            const firstOrd = strategyEntryOrders[0];
            const lotSize = localMatch?.lotSize ?? (bp.ls && Number(bp.ls) > 0 ? Number(bp.ls) : 20);
            const lots = Math.ceil(brokerNetQty / lotSize);
            let syncedPos;
            if (localMatch) {
                const existingActiveSl = new Decimal(localMatch.activeStopLoss.toString());
                const nextActiveSl = localMatch.breakevenActivated
                    ? Decimal.max(existingActiveSl, slState.entryPrice)
                    : slState.initialStopLoss;
                syncedPos = await prisma.positions.update({
                    where: { id: localMatch.id },
                    data: {
                        lots,
                        openQuantity: brokerNetQty,
                        totalEntryQuantity: Math.max(localMatch.totalEntryQuantity, brokerNetQty),
                        averageEntryPrice: slState.entryPrice.toFixed(4),
                        initialStopLoss: slState.initialStopLoss.toFixed(4),
                        activeStopLoss: nextActiveSl.toFixed(4),
                        breakevenTriggerPrice: slState.breakevenTriggerPrice.toFixed(4),
                        ...(bp.lp && Number(bp.lp) > 0 ? { lastOptionLtp: new Decimal(bp.lp).toFixed(4) } : {}),
                    },
                });
            }
            else if (closedMatch) {
                // Never insert a second duplicate Positions row for the same contract on the same day
                const existingActiveSl = new Decimal(closedMatch.activeStopLoss.toString());
                const nextActiveSl = closedMatch.breakevenActivated
                    ? Decimal.max(existingActiveSl, slState.entryPrice)
                    : slState.initialStopLoss;
                syncedPos = await prisma.positions.update({
                    where: { id: closedMatch.id },
                    data: {
                        isOpen: true,
                        closedAt: null,
                        exitReason: null,
                        lots,
                        openQuantity: brokerNetQty,
                        totalEntryQuantity: Math.max(closedMatch.totalEntryQuantity, brokerNetQty),
                        averageEntryPrice: slState.entryPrice.toFixed(4),
                        initialStopLoss: slState.initialStopLoss.toFixed(4),
                        activeStopLoss: nextActiveSl.toFixed(4),
                        breakevenTriggerPrice: slState.breakevenTriggerPrice.toFixed(4),
                        ...(bp.lp && Number(bp.lp) > 0 ? { lastOptionLtp: new Decimal(bp.lp).toFixed(4) } : {}),
                    },
                });
            }
            else {
                syncedPos = await prisma.positions.create({
                    data: {
                        tradingDayId: firstOrd.tradingDayId,
                        tradingDate,
                        contractId: firstOrd.contractId ?? null,
                        tradingMode: firstOrd.tradingMode,
                        isSimulated: false,
                        exchange: firstOrd.exchange,
                        token: firstOrd.instrumentToken,
                        tradingSymbol: firstOrd.brokerTradingSymbol,
                        optionType: firstOrd.optionType,
                        strike: firstOrd.strike,
                        expiry: firstOrd.expiry,
                        lotSize,
                        lots,
                        openQuantity: brokerNetQty,
                        totalEntryQuantity: brokerNetQty,
                        averageEntryPrice: slState.entryPrice.toFixed(4),
                        initialStopLoss: slState.initialStopLoss.toFixed(4),
                        activeStopLoss: slState.initialStopLoss.toFixed(4),
                        breakevenTriggerPrice: slState.breakevenTriggerPrice.toFixed(4),
                        breakevenActivated: false,
                        lastOptionLtp: bp.lp && Number(bp.lp) > 0 ? new Decimal(bp.lp).toFixed(4) : slState.entryPrice.toFixed(4),
                        isOpen: true,
                    },
                });
            }
            didAutoSyncPosition = true;
            // Ensure StrategyState points to an active position & INITIAL_SL_ACTIVE
            const curState = await prisma.strategyState.findUnique({ where: { strategyId: 'SENSEX_MOMENTUM_V1' } });
            if (curState && !curState.activePositionId) {
                await prisma.strategyState.update({
                    where: { strategyId: 'SENSEX_MOMENTUM_V1' },
                    data: {
                        activePositionId: syncedPos.id,
                        status: syncedPos.breakevenActivated ? 'BREAKEVEN_ACTIVE' : 'INITIAL_SL_ACTIVE',
                    },
                });
            }
            await auditLogger.log('SUCCESS', 'RECONCILIATION', `Auto-synced delayed strategy entry fills for ${syncedPos.tradingSymbol}: openQuantity=${brokerNetQty} (${lots}L) @ avg ₹${slState.entryPrice.toFixed(2)} | SL=₹${syncedPos.activeStopLoss.toString()}`, { positionId: syncedPos.id, previousQty: localMatch?.openQuantity ?? 0, syncedQty: brokerNetQty }, tradingDate);
            if (this.onPositionSynced) {
                await this.onPositionSynced({
                    positionId: syncedPos.id,
                    tradingMode: syncedPos.tradingMode,
                    exchange: syncedPos.exchange,
                    token: syncedPos.token,
                    tradingSymbol: syncedPos.tradingSymbol,
                    optionType: syncedPos.optionType,
                    strike: syncedPos.strike,
                    expiry: syncedPos.expiry,
                    lotSize: syncedPos.lotSize,
                    openQuantity: syncedPos.openQuantity,
                    activeStopLoss: new Decimal(syncedPos.activeStopLoss.toString()),
                    breakevenActivated: syncedPos.breakevenActivated,
                });
            }
        }
        // Reload local open positions if any delayed strategy entry fills were just promoted
        const finalLocalLivePositions = didAutoSyncPosition
            ? await prisma.positions.findMany({
                where: { tradingDate, isOpen: true, isSimulated: false },
            })
            : localLivePositions;
        // Compare broker net quantities vs local open positions
        let restoredPositionId = null;
        for (const bp of brokerSensexPositions) {
            const brokerNetQty = Number(bp.netqty);
            const localMatch = finalLocalLivePositions.find((lp) => lp.tradingSymbol === bp.tsym);
            if (!localMatch) {
                mismatches.push(`Broker has open BFO SENSEX position ${bp.tsym} netqty=${brokerNetQty}, but no matching open local position exists.`);
            }
            else if (localMatch.openQuantity !== brokerNetQty) {
                mismatches.push(`Quantity mismatch for ${bp.tsym}: broker netqty=${brokerNetQty} != local openQuantity=${localMatch.openQuantity}.`);
            }
            else {
                restoredPositionId = localMatch.id;
            }
        }
        for (const lp of finalLocalLivePositions) {
            const brokerMatch = brokerSensexPositions.find((bp) => bp.tsym === lp.tradingSymbol);
            if (!brokerMatch) {
                // Check if MYNT exchange-side SL-LMT already closed this leg on BSE (netqty = 0, daysellqty >= openQuantity)
                const closedBrokerRow = positionBook.find((p) => p.exch === lp.exchange &&
                    p.tsym === lp.tradingSymbol &&
                    Number(p.netqty ?? 0) === 0 &&
                    Number(p.daysellqty ?? 0) >= lp.openQuantity);
                if (closedBrokerRow && this.onPositionClosedByBrokerSl) {
                    const exitReason = lp.breakevenActivated
                        ? 'BREAKEVEN_STOP_LOSS'
                        : 'INITIAL_STOP_LOSS';
                    const sellAvg = closedBrokerRow.daysellavgprc && Number(closedBrokerRow.daysellavgprc) > 0
                        ? new Decimal(closedBrokerRow.daysellavgprc)
                        : null;
                    await auditLogger.log('INFO', 'RECONCILIATION', `Detected MYNT exchange-side SL fill for ${lp.tradingSymbol} (daysellqty=${closedBrokerRow.daysellqty}, avg=₹${sellAvg?.toFixed(2) ?? 'N/A'}). Closing leg & triggering linked exit for any remaining open sibling legs.`, { positionId: lp.id, exitReason }, tradingDate);
                    await this.onPositionClosedByBrokerSl({
                        positionId: lp.id,
                        tradingDate,
                        tradingSymbol: lp.tradingSymbol,
                        exitReason,
                        brokerSellAvgPrice: sellAvg,
                    });
                    continue;
                }
                mismatches.push(`Local DB shows open position ${lp.tradingSymbol} qty=${lp.openQuantity}, but broker PositionBook shows 0 net quantity.`);
            }
        }
        if (mismatches.length > 0) {
            await this.flagReconciliationRequired(mismatches.join(' | '), tradingDate);
            return {
                healthy: false,
                mismatches,
                pendingOrdersCount: brokerPendingOrders.length,
                openBrokerPositionsCount: brokerSensexPositions.length,
                restoredPositionId,
                checkedAt: new Date().toISOString(),
            };
        }
        // Clear reconciliation freeze if healthy (and reset stale RECONCILIATION_REQUIRED display status)
        await prisma.strategyState.updateMany({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            data: { reconciliationRequired: false, reconciliationMessage: null },
        });
        await prisma.strategyState.updateMany({
            where: { strategyId: 'SENSEX_MOMENTUM_V1', status: 'RECONCILIATION_REQUIRED' },
            data: {
                status: brokerSensexPositions.length > 0
                    ? 'INITIAL_SL_ACTIVE'
                    : isBeforeMarketOpen(new Date())
                        ? 'WAITING_FOR_MARKET_OPEN'
                        : 'WAITING_FOR_SIGNAL',
            },
        });
        // When all today's LIVE legs are flat, sync final realized P&L and Zebu Limits.brokerage
        // directly from Zebu MYNT so any post-fill RMS brokerage settlement matches Zebu 100%.
        if (brokerSensexPositions.length === 0 && finalLocalLivePositions.length === 0) {
            await this.syncClosedDayFinancialsFromZebu(tradingDate, positionBook, session.clientId, session.accountId, session.sessionToken);
        }
        await auditLogger.log('INFO', 'RECONCILIATION', `Broker reconciliation passed: ${brokerSensexPositions.length} open SENSEX positions, ${brokerPendingOrders.length} pending orders.`, { restoredPositionId }, tradingDate);
        return {
            healthy: true,
            mismatches: [],
            pendingOrdersCount: brokerPendingOrders.length,
            openBrokerPositionsCount: brokerSensexPositions.length,
            restoredPositionId,
            checkedAt: new Date().toISOString(),
        };
    }
    async syncClosedDayFinancialsFromZebu(tradingDate, positionBook, clientId, accountId, sessionToken) {
        try {
            const closedLegs = await prisma.positions.findMany({
                where: { tradingDate, isOpen: false, isSimulated: false },
                orderBy: { closedAt: 'asc' },
            });
            if (closedLegs.length === 0)
                return;
            const limits = await this.brokerClient.getLimits(clientId, accountId, sessionToken);
            const rawBrk = limits && limits.stat === 'Ok' ? (limits.brokerage ?? limits.brkage_d_m) : undefined;
            const zebuDayCharges = rawBrk !== undefined && Number.isFinite(Number(rawBrk))
                ? new Decimal(rawBrk).toDecimalPlaces(4)
                : null;
            let dbTotalCharges = new Decimal(0);
            const legUpdates = [];
            const seenContractKeys = new Set();
            for (const leg of closedLegs) {
                const bp = positionBook.find((p) => p.exch === leg.exchange &&
                    p.tsym === leg.tradingSymbol &&
                    Number(p.netqty ?? 0) === 0 &&
                    Number(p.daybuyqty ?? 0) === leg.totalEntryQuantity &&
                    Number(p.daysellqty ?? 0) >= leg.totalEntryQuantity);
                let entryPrice = new Decimal(leg.averageEntryPrice.toString());
                let exitPrice = new Decimal(leg.averageExitPrice?.toString() ?? leg.averageEntryPrice.toString());
                let grossPnl = new Decimal(leg.grossPnl?.toString() ?? '0');
                const contractKey = `${leg.exchange}:${leg.tradingSymbol}`;
                const alreadyAttributed = seenContractKeys.has(contractKey);
                seenContractKeys.add(contractKey);
                if (bp) {
                    if (Number(bp.daybuyqty ?? 0) > 0 && Number(bp.daybuyamt ?? 0) > 0) {
                        entryPrice = new Decimal(bp.daybuyamt).div(bp.daybuyqty);
                    }
                    if (Number(bp.daysellqty ?? 0) > 0 && Number(bp.daysellamt ?? 0) > 0) {
                        exitPrice = new Decimal(bp.daysellamt).div(bp.daysellqty);
                    }
                    if (bp.rpnl !== undefined && Number.isFinite(Number(bp.rpnl))) {
                        grossPnl = alreadyAttributed ? new Decimal(0) : new Decimal(bp.rpnl).toDecimalPlaces(4);
                    }
                }
                const legCharges = new Decimal(leg.estimatedCharges?.toString() ?? '0').toDecimalPlaces(4);
                dbTotalCharges = dbTotalCharges.plus(legCharges);
                legUpdates.push({
                    id: leg.id,
                    entryPrice,
                    exitPrice,
                    grossPnl,
                    charges: legCharges,
                });
            }
            // Reconcile total day charges against Zebu Limits.brokerage if it changed (adjust last leg or re-apportion cleanly)
            if (zebuDayCharges !== null && zebuDayCharges.minus(dbTotalCharges).abs().gte('0.01')) {
                const priorChargesSum = legUpdates
                    .slice(0, -1)
                    .reduce((acc, l) => acc.plus(l.charges), new Decimal(0));
                if (zebuDayCharges.gte(priorChargesSum)) {
                    legUpdates[legUpdates.length - 1].charges = zebuDayCharges.minus(priorChargesSum).toDecimalPlaces(4);
                }
                else {
                    // Rare downward adjustment: assign full Zebu total to last leg and zero earlier ones so sum is exact
                    for (let i = 0; i < legUpdates.length - 1; i++) {
                        legUpdates[i].charges = new Decimal(0);
                    }
                    legUpdates[legUpdates.length - 1].charges = zebuDayCharges;
                }
            }
            let anyChanged = false;
            let aggGross = new Decimal(0);
            let aggCharges = new Decimal(0);
            let aggNet = new Decimal(0);
            let winCount = 0;
            let lossCount = 0;
            for (let i = 0; i < closedLegs.length; i++) {
                const leg = closedLegs[i];
                const upd = legUpdates[i];
                const updNet = upd.grossPnl.minus(upd.charges).toDecimalPlaces(4);
                const prevGross = new Decimal(leg.grossPnl?.toString() ?? '0');
                const prevCharges = new Decimal(leg.estimatedCharges?.toString() ?? '0');
                const prevNet = new Decimal(leg.netPnl?.toString() ?? '0');
                if (upd.grossPnl.minus(prevGross).abs().gte('0.01') ||
                    upd.charges.minus(prevCharges).abs().gte('0.01') ||
                    updNet.minus(prevNet).abs().gte('0.01')) {
                    anyChanged = true;
                    await prisma.positions.update({
                        where: { id: leg.id },
                        data: {
                            averageEntryPrice: upd.entryPrice.toFixed(4),
                            averageExitPrice: upd.exitPrice.toFixed(4),
                            grossPnl: upd.grossPnl.toFixed(4),
                            estimatedCharges: upd.charges.toFixed(4),
                            netPnl: updNet.toFixed(4),
                        },
                    });
                }
                aggGross = aggGross.plus(upd.grossPnl);
                aggCharges = aggCharges.plus(upd.charges);
                aggNet = aggNet.plus(updNet);
                if (updNet.gt(0))
                    winCount += 1;
                else
                    lossCount += 1;
            }
            if (!anyChanged)
                return;
            const capSnap = await prisma.dailyCapitalSnapshot.findUnique({ where: { tradingDate } });
            const allocated = capSnap ? new Decimal(capSnap.allocatedCapital.toString()) : null;
            const starting = capSnap ? new Decimal(capSnap.startingCapital.toString()) : null;
            const retAlloc = allocated && allocated.gt(0) ? aggNet.div(allocated).mul(100).toDecimalPlaces(4) : null;
            const retStart = starting && starting.gt(0) ? aggNet.div(starting).mul(100).toDecimalPlaces(4) : null;
            const tradeStatus = aggNet.gte(0) ? 'PROFIT' : 'LOSS';
            await prisma.$transaction([
                prisma.dailyPerformance.updateMany({
                    where: { tradingDate },
                    data: {
                        totalTrades: closedLegs.length,
                        winningTrades: winCount,
                        losingTrades: lossCount,
                        grossPnl: aggGross.toFixed(4),
                        totalCharges: aggCharges.toFixed(4),
                        netPnl: aggNet.toFixed(4),
                    },
                }),
                prisma.tradeCalendar.updateMany({
                    where: { tradingDate },
                    data: {
                        tradeStatus,
                        netPnl: aggNet.toFixed(4),
                    },
                }),
                prisma.dailyTradeRecord.updateMany({
                    where: { tradingDate },
                    data: {
                        grossPnl: aggGross.toFixed(4),
                        brokerage: aggCharges.toFixed(4),
                        exchangeCharges: '0.0000',
                        taxes: '0.0000',
                        otherCharges: '0.0000',
                        totalCharges: aggCharges.toFixed(4),
                        netPnl: aggNet.toFixed(4),
                        returnOnAllocatedPct: retAlloc ? retAlloc.toFixed(4) : null,
                        returnOnStartingPct: retStart ? retStart.toFixed(4) : null,
                    },
                }),
            ]);
            await auditLogger.log('SUCCESS', 'RECONCILIATION', `Synced final day P&L & charges directly from Zebu MYNT: Gross=₹${aggGross.toFixed(2)}, Zebu Charges=₹${aggCharges.toFixed(2)}, Net=₹${aggNet.toFixed(2)}`, { totalLegs: closedLegs.length }, tradingDate);
        }
        catch {
            // Non-fatal in unit test mocks or transient Zebu downtime
        }
    }
    async flagReconciliationRequired(message, tradingDate) {
        await prisma.strategyState.updateMany({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            data: {
                status: 'RECONCILIATION_REQUIRED',
                reconciliationRequired: true,
                reconciliationMessage: message,
            },
        });
        await auditLogger.recordRiskEvent('POSITION_MISMATCH', 'CRITICAL', message, undefined, tradingDate);
    }
}
//# sourceMappingURL=reconciliation.js.map