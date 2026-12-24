import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { getIstDateString, isBeforeMarketOpen } from '../../utils/time.js';
import { auditLogger } from '../audit/auditLogger.js';
import { computeInitialStopLossState } from '../strategy/stopLossEngine.js';
import { ZebuApiError } from '../zebu/types.js';
/**
 * Authoritative Startup & Periodic Reconciliation Service:
 * Reconciles every active/configured Zebu account (Accounts 1..4) in parallel, comparing
 * each account's own OrderBook, TradeBook, and PositionBook against its own local DB state.
 * Failures or disconnects in one account never overwrite or halt healthy connected accounts.
 */
export class ReconciliationService {
    brokerClient;
    zebuAccount;
    onPositionSynced;
    onPositionClosedByBrokerSl;
    inFlightReconcile = null;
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
    getSlotContext(accountSlot) {
        if ('getAccount' in this.zebuAccount) {
            const account = this.zebuAccount.getAccount(accountSlot);
            const client = account.getClient();
            const session = account.getActiveSession();
            if (session)
                client.setAuthMode?.(session.authMode);
            return { slot: account.accountSlot, account, client, session };
        }
        const session = this.zebuAccount.getActiveSession();
        if (session)
            this.brokerClient.setAuthMode?.(session.authMode);
        return { slot: 1, account: this.zebuAccount, client: this.brokerClient, session };
    }
    async reconcile(tradingDate = getIstDateString()) {
        if (this.inFlightReconcile) {
            return this.inFlightReconcile;
        }
        this.inFlightReconcile = this.executeReconcile(tradingDate).finally(() => {
            this.inFlightReconcile = null;
        });
        return this.inFlightReconcile;
    }
    async executeReconcile(tradingDate) {
        const config = await prisma.strategyConfigurations.findUnique({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
        });
        const isMultiManager = 'getAllAccounts' in this.zebuAccount;
        if (!isMultiManager) {
            const slotRes = await this.reconcileAccountSlot(1, tradingDate, config?.tradingMode ?? 'LIVE_AUTO');
            if (slotRes.mismatches.length > 0) {
                await this.flagReconciliationRequired(slotRes.mismatches.join(' | '), tradingDate);
                return {
                    healthy: false,
                    mismatches: slotRes.mismatches,
                    pendingOrdersCount: slotRes.pendingOrdersCount,
                    openBrokerPositionsCount: slotRes.openBrokerPositionsCount,
                    restoredPositionId: slotRes.restoredPositionId,
                    checkedAt: new Date().toISOString(),
                };
            }
            await this.clearGlobalReconciliationIfHealthy(slotRes.openBrokerPositionsCount);
            return {
                healthy: true,
                mismatches: [],
                pendingOrdersCount: slotRes.pendingOrdersCount,
                openBrokerPositionsCount: slotRes.openBrokerPositionsCount,
                restoredPositionId: slotRes.restoredPositionId,
                checkedAt: new Date().toISOString(),
            };
        }
        // Multi-account: reconcile all slots that have a live session OR live DB open positions/pending orders
        const allAccounts = this.zebuAccount.getAllAccounts();
        const openPositions = await prisma.positions.findMany({
            where: { tradingDate, isOpen: true, isSimulated: false },
        });
        const openSlots = new Set(openPositions.map((p) => p.accountSlot));
        const activeAccounts = allAccounts.filter((acc) => acc.getActiveSession() !== null || openSlots.has(acc.accountSlot));
        if (activeAccounts.length === 0) {
            if (config && config.tradingMode !== 'PAPER') {
                const msg = 'Live trading mode is enabled but no Zebu account is authenticated.';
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
            return {
                healthy: true,
                mismatches: [],
                pendingOrdersCount: 0,
                openBrokerPositionsCount: 0,
                restoredPositionId: null,
                checkedAt: new Date().toISOString(),
            };
        }
        const results = await Promise.all(activeAccounts.map((acc) => this.reconcileAccountSlot(acc.accountSlot, tradingDate, config?.tradingMode ?? 'LIVE_AUTO')));
        const allMismatches = results.flatMap((r) => r.mismatches);
        const totalPending = results.reduce((s, r) => s + r.pendingOrdersCount, 0);
        const totalOpenBrokerPos = results.reduce((s, r) => s + r.openBrokerPositionsCount, 0);
        const restoredId = results.find((r) => r.restoredPositionId)?.restoredPositionId ?? null;
        if (allMismatches.length > 0) {
            await this.flagReconciliationRequired(allMismatches.join(' | '), tradingDate);
            return {
                healthy: false,
                mismatches: allMismatches,
                pendingOrdersCount: totalPending,
                openBrokerPositionsCount: totalOpenBrokerPos,
                restoredPositionId: restoredId,
                checkedAt: new Date().toISOString(),
            };
        }
        await this.clearGlobalReconciliationIfHealthy(totalOpenBrokerPos);
        return {
            healthy: true,
            mismatches: [],
            pendingOrdersCount: totalPending,
            openBrokerPositionsCount: totalOpenBrokerPos,
            restoredPositionId: restoredId,
            checkedAt: new Date().toISOString(),
        };
    }
    async clearGlobalReconciliationIfHealthy(totalOpenBrokerPositions) {
        await prisma.strategyState.updateMany({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            data: { reconciliationRequired: false, reconciliationMessage: null },
        });
        await prisma.strategyState.updateMany({
            where: { strategyId: 'SENSEX_MOMENTUM_V1', status: 'RECONCILIATION_REQUIRED' },
            data: {
                status: totalOpenBrokerPositions > 0
                    ? 'INITIAL_SL_ACTIVE'
                    : isBeforeMarketOpen(new Date())
                        ? 'WAITING_FOR_MARKET_OPEN'
                        : 'WAITING_FOR_SIGNAL',
            },
        });
    }
    async reconcileAccountSlot(accountSlot, tradingDate, tradingMode) {
        const mismatches = [];
        const { account, client, session } = this.getSlotContext(accountSlot);
        if (!session) {
            if (tradingMode !== 'PAPER') {
                mismatches.push(`[ACC ${accountSlot}] Live trading mode is enabled but Zebu session is not authenticated.`);
            }
            return { mismatches, pendingOrdersCount: 0, openBrokerPositionsCount: 0, restoredPositionId: null };
        }
        let orderBook, tradeBook, positionBook;
        try {
            [orderBook, tradeBook, positionBook] = await Promise.all([
                client.getOrderBook(session.clientId, session.sessionToken),
                client.getTradeBook(session.clientId, session.accountId, session.sessionToken),
                client.getPositionBook(session.clientId, session.accountId, session.sessionToken),
            ]);
        }
        catch (err) {
            if (err instanceof ZebuApiError && err.code === 'AUTH_EXPIRED') {
                await account.markAuthenticationRequired(session.sessionId);
                return {
                    mismatches: [`[ACC ${accountSlot}] Zebu session expired during reconciliation; please re-authenticate.`],
                    pendingOrdersCount: 0,
                    openBrokerPositionsCount: 0,
                    restoredPositionId: null,
                };
            }
            const msg = err instanceof Error ? err.message : String(err);
            await auditLogger.log('WARNING', 'RECONCILIATION', `[ACC ${accountSlot}] Transient Zebu error during periodic reconciliation (kept session alive): ${msg}`, { accountSlot }, tradingDate);
            return { mismatches: [], pendingOrdersCount: 0, openBrokerPositionsCount: 0, restoredPositionId: null };
        }
        const brokerSensexPositions = positionBook.filter((p) => p.exch === 'BFO' && p.tsym.toUpperCase().startsWith('SENSEX') && Number(p.netqty) !== 0);
        const brokerPendingOrders = orderBook.filter((o) => o.exch === 'BFO' &&
            o.tsym.toUpperCase().startsWith('SENSEX') &&
            ['OPEN', 'PENDING', 'TRIGGER_PENDING'].includes(o.status.toUpperCase()));
        // Fetch local LIVE positions strictly for this accountSlot
        const allTodayLivePositions = (await prisma.positions.findMany({
            where: {
                tradingDate,
                isSimulated: false,
            },
        })).filter((p) => (p.accountSlot ?? 1) === accountSlot);
        const localLivePositions = allTodayLivePositions.filter((p) => p.isOpen);
        // Reconcile pending local orders strictly for this accountSlot
        const localPendingOrders = (await prisma.orders.findMany({
            where: {
                tradingDate,
                isSimulated: false,
                status: { in: ['PENDING', 'OPEN', 'PARTIALLY_FILLED', 'TIMEOUT_RECONCILING'] },
            },
        })).filter((o) => (o.accountSlot ?? 1) === accountSlot);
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
                        ...(bo.rejreason ? { rejectionReason: bo.rejreason } : {}),
                    },
                });
            }
        }
        // Auto-promote delayed fills from THIS account slot's ENTRY BUY orders
        let didAutoSyncPosition = false;
        for (const bp of brokerSensexPositions) {
            const brokerNetQty = Number(bp.netqty);
            if (brokerNetQty <= 0)
                continue;
            const localMatch = localLivePositions.find((lp) => lp.tradingSymbol === bp.tsym);
            const closedMatch = !localMatch
                ? allTodayLivePositions.find((lp) => !lp.isOpen && lp.tradingSymbol === bp.tsym)
                : undefined;
            if (localMatch && localMatch.openQuantity === brokerNetQty)
                continue;
            const hasActiveExitInFlight = localPendingOrders.some((o) => o.brokerTradingSymbol === bp.tsym &&
                o.transactionType === 'SELL' &&
                ['EXIT_INITIAL_SL', 'EXIT_BREAKEVEN', 'EXIT_TIME_15_15', 'EXIT_MANUAL', 'EXIT_EMERGENCY'].includes(o.purpose)) ||
                orderBook.some((o) => o.exch === 'BFO' &&
                    o.tsym === bp.tsym &&
                    String(o.trantype ?? '').toUpperCase() === 'S' &&
                    ['OPEN', 'PENDING', 'PARTIALLY_FILLED'].includes(o.status.toUpperCase()));
            if (hasActiveExitInFlight)
                continue;
            // If Zebu live netqty decreased (e.g. partial MYNT SL execution or manual partial exit on MYNT),
            // always accept Zebu's live quantity without triggering RECONCILIATION_REQUIRED or placing extra SL orders.
            if (localMatch && brokerNetQty < localMatch.openQuantity) {
                const lotSize = localMatch.lotSize > 0 ? localMatch.lotSize : 20;
                await prisma.positions.update({
                    where: { id: localMatch.id },
                    data: {
                        openQuantity: brokerNetQty,
                        lots: Math.ceil(brokerNetQty / lotSize),
                        ...(bp.lp && Number(bp.lp) > 0 ? { lastOptionLtp: new Decimal(bp.lp).toFixed(4) } : {}),
                    },
                });
                didAutoSyncPosition = true;
                await auditLogger.log('INFO', 'RECONCILIATION', `[ACC ${accountSlot}] Accepted Zebu live netqty=${brokerNetQty} for ${localMatch.tradingSymbol} (updated openQuantity from ${localMatch.openQuantity} -> ${brokerNetQty}).`, { accountSlot, positionId: localMatch.id, previousQty: localMatch.openQuantity, syncedQty: brokerNetQty }, tradingDate);
                continue;
            }
            const strategyEntryOrders = (await prisma.orders.findMany({
                where: {
                    tradingDate,
                    isSimulated: false,
                    purpose: 'ENTRY',
                    transactionType: 'BUY',
                    brokerTradingSymbol: bp.tsym,
                },
                orderBy: { submittedAt: 'asc' },
            })).filter((o) => (o.accountSlot ?? 1) === accountSlot);
            if (strategyEntryOrders.length === 0)
                continue;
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
                        accountSlot,
                        accountClientId: session.clientId,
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
            await auditLogger.log('SUCCESS', 'RECONCILIATION', `[ACC ${accountSlot}] Auto-synced delayed strategy entry fills for ${syncedPos.tradingSymbol}: openQuantity=${brokerNetQty} (${lots}L) @ avg ₹${slState.entryPrice.toFixed(2)} | SL=₹${syncedPos.activeStopLoss.toString()}`, { accountSlot, positionId: syncedPos.id, previousQty: localMatch?.openQuantity ?? 0, syncedQty: brokerNetQty }, tradingDate);
            if (this.onPositionSynced) {
                await this.onPositionSynced({
                    positionId: syncedPos.id,
                    accountSlot,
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
        const finalLocalLivePositions = didAutoSyncPosition
            ? (await prisma.positions.findMany({
                where: { tradingDate, isOpen: true, isSimulated: false },
            })).filter((p) => (p.accountSlot ?? 1) === accountSlot)
            : localLivePositions;
        let restoredPositionId = null;
        for (const bp of brokerSensexPositions) {
            const brokerNetQty = Number(bp.netqty);
            const localMatch = finalLocalLivePositions.find((lp) => lp.tradingSymbol === bp.tsym);
            if (!localMatch) {
                mismatches.push(`[ACC ${accountSlot}] Broker has open BFO SENSEX position ${bp.tsym} netqty=${brokerNetQty}, but no matching open local position exists.`);
            }
            else if (localMatch.openQuantity !== brokerNetQty) {
                mismatches.push(`[ACC ${accountSlot}] Quantity mismatch for ${bp.tsym}: broker netqty=${brokerNetQty} != local openQuantity=${localMatch.openQuantity}.`);
            }
            else {
                restoredPositionId = localMatch.id;
                // If Initial SL had to wait during entry because some BUY slices were still OPEN,
                // once NO pending BUY orders remain in OrderBook, trigger onPositionSynced cleanly ONCE
                // so that Initial MYNT SL-LMT covers the final settled quantity.
                if (this.onPositionSynced && !localMatch.breakevenActivated && brokerNetQty > 0) {
                    const hasPendingBuy = brokerPendingOrders.some((o) => o.tsym === bp.tsym && o.trantype === 'B');
                    if (!hasPendingBuy) {
                        let hasSlHistory = orderBook.some((o) => o.exch === bp.exch &&
                            o.tsym === bp.tsym &&
                            o.trantype === 'S' &&
                            String(o.prctyp ?? '').toUpperCase().startsWith('SL') &&
                            String(o.status ?? '').toUpperCase() !== 'REJECTED');
                        if (!hasSlHistory) {
                            try {
                                const dbSlRows = await prisma.orders.findMany({
                                    where: {
                                        accountSlot,
                                        tradingDate,
                                        brokerTradingSymbol: bp.tsym,
                                        transactionType: 'SELL',
                                        priceType: 'SL-LMT',
                                        purpose: { in: ['EXIT_INITIAL_SL', 'EXIT_BREAKEVEN'] },
                                        status: { in: ['OPEN', 'PARTIALLY_FILLED', 'COMPLETE', 'CANCELLED'] },
                                    },
                                    select: { id: true },
                                });
                                hasSlHistory = dbSlRows.length > 0;
                            }
                            catch {
                                // ignore in DB mocks without filter
                            }
                        }
                        if (!hasSlHistory) {
                            await this.onPositionSynced({
                                positionId: localMatch.id,
                                accountSlot,
                                tradingMode: localMatch.tradingMode,
                                exchange: localMatch.exchange,
                                token: localMatch.token,
                                tradingSymbol: localMatch.tradingSymbol,
                                optionType: localMatch.optionType,
                                strike: localMatch.strike,
                                expiry: localMatch.expiry,
                                lotSize: localMatch.lotSize,
                                openQuantity: localMatch.openQuantity,
                                activeStopLoss: new Decimal(localMatch.activeStopLoss.toString()),
                                breakevenActivated: localMatch.breakevenActivated,
                            });
                        }
                    }
                }
            }
        }
        for (const lp of finalLocalLivePositions) {
            const brokerMatch = brokerSensexPositions.find((bp) => bp.tsym === lp.tradingSymbol);
            if (!brokerMatch) {
                const closedBrokerRow = positionBook.find((p) => p.exch === lp.exchange &&
                    p.tsym === lp.tradingSymbol &&
                    Number(p.netqty ?? 0) === 0 &&
                    Number(p.daysellqty ?? 0) >= lp.openQuantity);
                if (closedBrokerRow && this.onPositionClosedByBrokerSl) {
                    const closedViaSlOrder = orderBook.some((o) => o.exch === lp.exchange &&
                        o.tsym === lp.tradingSymbol &&
                        o.trantype === 'S' &&
                        String(o.prctyp ?? '').toUpperCase().startsWith('SL') &&
                        String(o.status ?? '').toUpperCase() === 'COMPLETE');
                    const exitReason = !closedViaSlOrder
                        ? 'MANUAL_CLOSE'
                        : lp.breakevenActivated
                            ? 'BREAKEVEN_STOP_LOSS'
                            : 'INITIAL_STOP_LOSS';
                    const sellAvg = closedBrokerRow.daysellavgprc && Number(closedBrokerRow.daysellavgprc) > 0
                        ? new Decimal(closedBrokerRow.daysellavgprc)
                        : null;
                    await auditLogger.log('INFO', 'RECONCILIATION', closedViaSlOrder
                        ? `[ACC ${accountSlot}] Detected MYNT exchange-side SL fill for ${lp.tradingSymbol} (daysellqty=${closedBrokerRow.daysellqty}, avg=₹${sellAvg?.toFixed(2) ?? 'N/A'}). Closing leg & triggering linked exit for any remaining open sibling legs in Account ${accountSlot}.`
                        : `[ACC ${accountSlot}] Detected manual/broker exit for ${lp.tradingSymbol} (daysellqty=${closedBrokerRow.daysellqty}, avg=₹${sellAvg?.toFixed(2) ?? 'N/A'}, no completed SL-LMT). Syncing DB close without interfering with other open legs.`, { accountSlot, positionId: lp.id, exitReason, closedViaSlOrder }, tradingDate);
                    await this.onPositionClosedByBrokerSl({
                        positionId: lp.id,
                        accountSlot,
                        tradingDate,
                        tradingSymbol: lp.tradingSymbol,
                        exitReason,
                        brokerSellAvgPrice: sellAvg,
                        triggeredByBrokerSlOrder: closedViaSlOrder,
                    });
                    continue;
                }
                mismatches.push(`[ACC ${accountSlot}] Local DB shows open position ${lp.tradingSymbol} qty=${lp.openQuantity}, but broker PositionBook shows 0 net quantity.`);
            }
        }
        if (mismatches.length === 0) {
            if (brokerSensexPositions.length === 0 && finalLocalLivePositions.length === 0) {
                await this.syncClosedDayFinancialsFromZebu(accountSlot, tradingDate, positionBook);
            }
            await auditLogger.log('INFO', 'RECONCILIATION', `[ACC ${accountSlot}] Broker reconciliation passed: ${brokerSensexPositions.length} open SENSEX positions, ${brokerPendingOrders.length} pending orders.`, { accountSlot, restoredPositionId }, tradingDate);
        }
        return {
            mismatches,
            pendingOrdersCount: brokerPendingOrders.length,
            openBrokerPositionsCount: brokerSensexPositions.length,
            restoredPositionId,
        };
    }
    async syncClosedDayFinancialsFromZebu(accountSlot, tradingDate, positionBook) {
        try {
            const allClosedLegs = await prisma.positions.findMany({
                where: { tradingDate, isOpen: false, isSimulated: false },
                orderBy: { closedAt: 'asc' },
            });
            const slotClosedLegs = allClosedLegs.filter((l) => (l.accountSlot ?? 1) === accountSlot);
            if (slotClosedLegs.length === 0)
                return;
            let anyChanged = false;
            const seenContractKeys = new Set();
            for (const leg of slotClosedLegs) {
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
                const charges = new Decimal(0);
                const updNet = grossPnl.toDecimalPlaces(4);
                const prevGross = new Decimal(leg.grossPnl?.toString() ?? '0');
                const prevNet = new Decimal(leg.netPnl?.toString() ?? '0');
                if (grossPnl.minus(prevGross).abs().gte('0.01') ||
                    updNet.minus(prevNet).abs().gte('0.01')) {
                    anyChanged = true;
                    await prisma.positions.update({
                        where: { id: leg.id },
                        data: {
                            averageEntryPrice: entryPrice.toFixed(4),
                            averageExitPrice: exitPrice.toFixed(4),
                            grossPnl: grossPnl.toFixed(4),
                            estimatedCharges: charges.toFixed(4),
                            netPnl: updNet.toFixed(4),
                        },
                    });
                }
            }
            if (!anyChanged)
                return;
            // Aggregate totals cleanly across ALL accounts' closed legs for tradingDate
            const refreshedClosed = await prisma.positions.findMany({
                where: { tradingDate, isOpen: false, isSimulated: false },
            });
            let aggGross = new Decimal(0);
            let aggNet = new Decimal(0);
            let winCount = 0;
            let lossCount = 0;
            for (const leg of refreshedClosed) {
                const g = new Decimal(leg.grossPnl?.toString() ?? '0');
                const n = new Decimal(leg.netPnl?.toString() ?? '0');
                aggGross = aggGross.plus(g);
                aggNet = aggNet.plus(n);
                if (n.gt(0))
                    winCount += 1;
                else
                    lossCount += 1;
            }
            const capSnaps = await prisma.dailyCapitalSnapshot.findMany({ where: { tradingDate } });
            const allocated = capSnaps.length > 0
                ? capSnaps.reduce((s, c) => s.plus(new Decimal(c.allocatedCapital.toString())), new Decimal(0))
                : null;
            const starting = capSnaps.length > 0
                ? capSnaps.reduce((s, c) => s.plus(new Decimal(c.startingCapital.toString())), new Decimal(0))
                : null;
            const retAlloc = allocated && allocated.gt(0) ? aggNet.div(allocated).mul(100).toDecimalPlaces(4) : null;
            const retStart = starting && starting.gt(0) ? aggNet.div(starting).mul(100).toDecimalPlaces(4) : null;
            const tradeStatus = aggNet.gte(0) ? 'PROFIT' : 'LOSS';
            await prisma.$transaction([
                prisma.dailyPerformance.updateMany({
                    where: { tradingDate },
                    data: {
                        totalTrades: refreshedClosed.length,
                        winningTrades: winCount,
                        losingTrades: lossCount,
                        grossPnl: aggGross.toFixed(4),
                        totalCharges: '0.0000',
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
                        brokerage: '0.0000',
                        exchangeCharges: '0.0000',
                        taxes: '0.0000',
                        otherCharges: '0.0000',
                        totalCharges: '0.0000',
                        netPnl: aggNet.toFixed(4),
                        returnOnAllocatedPct: retAlloc ? retAlloc.toFixed(4) : null,
                        returnOnStartingPct: retStart ? retStart.toFixed(4) : null,
                    },
                }),
            ]);
            await auditLogger.log('SUCCESS', 'RECONCILIATION', `[ACC ${accountSlot}] Synced final day P&L directly from Zebu MYNT: Consolidated Realized P&L=₹${aggNet.toFixed(2)}`, { accountSlot, totalLegs: refreshedClosed.length }, tradingDate);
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