import { prisma } from '../../db/prisma.js';
import { Decimal } from '../../utils/decimal.js';
import { getIstDateString } from '../../utils/time.js';
import { auditLogger } from '../audit/auditLogger.js';
/**
 * Broker Position & Order Reconciliation Service (Startup + Periodic).
 * Broker's verified OrderBook, TradeBook, and PositionBook are the ultimate source of truth.
 * If an unresolved mismatch exists, freezes new entries and raises a CRITICAL risk event.
 */
export class ReconciliationService {
    brokerClient;
    zebuAccount;
    constructor(brokerClient, zebuAccount) {
        this.brokerClient = brokerClient;
        this.zebuAccount = zebuAccount;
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
        const [orderBook, tradeBook, positionBook] = await Promise.all([
            this.brokerClient.getOrderBook(session.clientId, session.sessionToken),
            this.brokerClient.getTradeBook(session.clientId, session.accountId, session.sessionToken),
            this.brokerClient.getPositionBook(session.clientId, session.accountId, session.sessionToken),
        ]);
        // Filter broker records relevant to BFO SENSEX options
        const brokerSensexPositions = positionBook.filter((p) => p.exch === 'BFO' && p.tsym.toUpperCase().startsWith('SENSEX') && Number(p.netqty) !== 0);
        const brokerPendingOrders = orderBook.filter((o) => o.exch === 'BFO' &&
            o.tsym.toUpperCase().startsWith('SENSEX') &&
            ['OPEN', 'PENDING', 'TRIGGER_PENDING'].includes(o.status.toUpperCase()));
        // Fetch local LIVE open positions for today
        const localLivePositions = await prisma.positions.findMany({
            where: {
                tradingDate,
                isOpen: true,
                isSimulated: false,
            },
        });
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
        // Compare broker net quantities vs local open positions
        let restoredPositionId = null;
        for (const bp of brokerSensexPositions) {
            const brokerNetQty = Number(bp.netqty);
            const localMatch = localLivePositions.find((lp) => lp.tradingSymbol === bp.tsym);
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
        for (const lp of localLivePositions) {
            const brokerMatch = brokerSensexPositions.find((bp) => bp.tsym === lp.tradingSymbol);
            if (!brokerMatch) {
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
        // Clear reconciliation freeze if healthy
        await prisma.strategyState.updateMany({
            where: { strategyId: 'SENSEX_MOMENTUM_V1' },
            data: { reconciliationRequired: false, reconciliationMessage: null },
        });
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