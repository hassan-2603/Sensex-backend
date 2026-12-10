import crypto from 'crypto';
import { prisma } from '../../db/prisma.js';
import { calculateWeightedAveragePrice, Decimal, roundToTickSize } from '../../utils/decimal.js';
import { auditLogger } from '../audit/auditLogger.js';
import { ZebuApiError } from '../zebu/types.js';
function mapBrokerStatus(rawStatus) {
    const s = rawStatus.toUpperCase();
    if (s === 'COMPLETE' || s === 'TRADED')
        return 'COMPLETE';
    if (s === 'REJECTED')
        return 'REJECTED';
    if (s === 'CANCELED' || s === 'CANCELLED')
        return 'CANCELLED';
    if (s === 'OPEN' || s === 'TRIGGER_PENDING')
        return 'OPEN';
    if (s === 'PENDING' || s === 'VALIDATION PENDING' || s === 'OPEN PENDING')
        return 'PENDING';
    return 'PENDING';
}
/**
 * Production Order Execution Engine:
 * - Enforces idempotency keys (prevents duplicate order submission)
 * - Never trusts PlaceOrder HTTP 200 alone; verifies via OrderBook + TradeBook
 * - On network timeout, reconciles broker OrderBook/TradeBook by idempotency remarks before retrying
 * - Computes exact weighted-average fill price from actual fills (handles partial fills)
 * - Supports Paper Mode simulated fills using live option premium
 */
export class OrderExecutionEngine {
    brokerClient;
    zebuAccount;
    constructor(brokerClient, zebuAccount) {
        this.brokerClient = brokerClient;
        this.zebuAccount = zebuAccount;
    }
    async submitAndVerifyOrder(req) {
        // 1. Idempotency check: if order with this idempotencyKey already exists, return its verified state
        const existing = await prisma.orders.findUnique({
            where: { idempotencyKey: req.idempotencyKey },
        });
        if (existing) {
            await auditLogger.log('WARNING', 'ORDER', `Duplicate order request blocked by idempotency key: ${req.idempotencyKey}`, {
                existingOrderId: existing.id,
                status: existing.status,
            });
            return {
                internalOrderId: existing.id,
                brokerOrderId: existing.brokerOrderId,
                status: existing.status,
                requestedQuantity: existing.requestedQuantity,
                filledQuantity: existing.filledQuantity,
                pendingQuantity: existing.pendingQuantity,
                averageFillPrice: existing.averageFillPrice ? new Decimal(existing.averageFillPrice.toString()) : null,
                isSimulated: existing.isSimulated,
                rejectionReason: existing.rejectionReason ?? undefined,
            };
        }
        const isSimulated = req.tradingMode === 'PAPER';
        const { priceType, limitPrice } = this.computeOrderPricing(req.side, req.referenceOptionLtp, req.contract.tickSize, req.executionPolicy, req.marketableLimitBufferPct, req.purpose, req.maxAcceptableUnitPrice);
        // 2. Persist initial order record BEFORE calling broker
        const dbOrder = await prisma.orders.create({
            data: {
                idempotencyKey: req.idempotencyKey,
                strategyId: req.strategyId ?? 'SENSEX_MOMENTUM_V1',
                tradingDayId: req.tradingDayId,
                tradingDate: req.tradingDate,
                signalId: req.signalId ?? null,
                contractId: req.contract.id ?? null,
                tradingMode: req.tradingMode,
                isSimulated,
                brokerTradingSymbol: req.contract.tradingSymbol,
                instrumentToken: req.contract.token,
                exchange: req.contract.exchange,
                optionType: req.contract.optionType,
                strike: req.contract.strike,
                expiry: req.contract.expiryDate,
                transactionType: req.side,
                productType: req.productType,
                priceType,
                requestedPrice: limitPrice ? limitPrice.toFixed(4) : null,
                requestedQuantity: req.quantity,
                filledQuantity: 0,
                pendingQuantity: req.quantity,
                status: 'CREATED',
                purpose: req.purpose,
            },
        });
        // 3. PAPER MODE: Simulate fill using actual live option premium
        if (isSimulated) {
            return this.executePaperFill(dbOrder.id, req);
        }
        // 4. LIVE MODE: Verify active Zebu session
        const session = this.zebuAccount.getActiveSession();
        if (!session) {
            await prisma.orders.update({
                where: { id: dbOrder.id },
                data: { status: 'FAILED', rejectionReason: 'Zebu session is not authenticated or has expired.' },
            });
            await auditLogger.log('ERROR', 'ORDER', 'Order blocked: Zebu session expired or disconnected', {
                internalOrderId: dbOrder.id,
            });
            return {
                internalOrderId: dbOrder.id,
                brokerOrderId: null,
                status: 'FAILED',
                requestedQuantity: req.quantity,
                filledQuantity: 0,
                pendingQuantity: req.quantity,
                averageFillPrice: null,
                isSimulated: false,
                rejectionReason: 'Zebu session is not authenticated or has expired.',
            };
        }
        const remarksTag = `SX_${dbOrder.id.slice(-12)}`;
        let brokerOrderId = null;
        try {
            await auditLogger.log('INFO', 'ORDER', `Submitting LIVE ${req.side} order for ${req.contract.tradingSymbol} qty=${req.quantity}`, {
                internalOrderId: dbOrder.id,
                priceType,
                requestedPrice: limitPrice?.toFixed(2) ?? 'MKT',
                purpose: req.purpose,
            });
            const res = await this.brokerClient.placeOrder({
                uid: session.clientId,
                actid: session.accountId,
                exch: req.contract.exchange,
                tsym: req.contract.tradingSymbol,
                qty: String(req.quantity),
                prc: priceType === 'MKT' ? '0' : (limitPrice?.toFixed(2) ?? '0'),
                prd: req.productType,
                trantype: req.side === 'BUY' ? 'B' : 'S',
                prctyp: priceType,
                ret: 'DAY',
                remarks: remarksTag,
            }, session.sessionToken);
            if (res.stat !== 'Ok' || !res.norenordno) {
                const reason = res.emsg ?? 'Broker rejected PlaceOrder request';
                await prisma.orders.update({
                    where: { id: dbOrder.id },
                    data: {
                        status: 'REJECTED',
                        rejectionReason: reason,
                        rawBrokerResponse: res,
                    },
                });
                await auditLogger.log('ERROR', 'ORDER', `Broker rejected order: ${reason}`, {
                    internalOrderId: dbOrder.id,
                    purpose: req.purpose,
                });
                return {
                    internalOrderId: dbOrder.id,
                    brokerOrderId: null,
                    status: 'REJECTED',
                    requestedQuantity: req.quantity,
                    filledQuantity: 0,
                    pendingQuantity: req.quantity,
                    averageFillPrice: null,
                    isSimulated: false,
                    rejectionReason: reason,
                };
            }
            brokerOrderId = res.norenordno;
            await prisma.orders.update({
                where: { id: dbOrder.id },
                data: {
                    brokerOrderId,
                    status: 'PENDING',
                    rawBrokerResponse: res,
                },
            });
        }
        catch (err) {
            if (err instanceof ZebuApiError && err.code === 'AUTH_EXPIRED') {
                await this.zebuAccount.markAuthenticationRequired(session.sessionId);
            }
            // CRITICAL: On TIMEOUT or NETWORK error, DO NOT blindly retry!
            // Reconcile broker OrderBook using remarksTag to determine if broker actually accepted it.
            if (err instanceof ZebuApiError && (err.code === 'TIMEOUT' || err.code === 'NETWORK')) {
                await prisma.orders.update({
                    where: { id: dbOrder.id },
                    data: { status: 'TIMEOUT_RECONCILING', rejectionReason: err.message },
                });
                await auditLogger.log('WARNING', 'ORDER', `PlaceOrder ${err.code}; reconciling OrderBook before taking any further action`, { internalOrderId: dbOrder.id, remarksTag });
                const reconciled = await this.reconcileAfterTimeout(dbOrder.id, session.clientId, session.accountId, session.sessionToken, remarksTag, req.contract.tradingSymbol, req.quantity);
                return reconciled;
            }
            const reason = err instanceof Error ? err.message : String(err);
            await prisma.orders.update({
                where: { id: dbOrder.id },
                data: { status: 'FAILED', rejectionReason: reason },
            });
            return {
                internalOrderId: dbOrder.id,
                brokerOrderId: null,
                status: 'FAILED',
                requestedQuantity: req.quantity,
                filledQuantity: 0,
                pendingQuantity: req.quantity,
                averageFillPrice: null,
                isSimulated: false,
                rejectionReason: reason,
            };
        }
        // 5. Verify actual execution via OrderBook and TradeBook (never assume fill from PlaceOrder response)
        return this.verifyOrderExecution(dbOrder.id, brokerOrderId, session.clientId, session.accountId, session.sessionToken, req.quantity);
    }
    computeOrderPricing(side, ltp, tickSize, policy, bufferPct, purpose, maxAcceptableUnitPrice) {
        // CRITICAL CAPITAL SAFETY: ENTRY BUY orders with a capital spending ceiling MUST use a
        // strictly capped Limit price so execution can NEVER exceed the configured allocation.
        if (side === 'BUY' && purpose === 'ENTRY' && maxAcceptableUnitPrice) {
            const factor = bufferPct.div(100);
            const buffered = roundToTickSize(ltp.mul(new Decimal(1).plus(factor)), tickSize, 'UP');
            const cappedMax = roundToTickSize(maxAcceptableUnitPrice, tickSize, 'DOWN');
            const safeLimit = Decimal.min(buffered, cappedMax);
            if (safeLimit.lte(0)) {
                throw new Error('Computed safe entry limit price is non-positive; order blocked to protect capital ceiling.');
            }
            return { priceType: 'LMT', limitPrice: safeLimit };
        }
        if (policy === 'MARKET_ONLY') {
            return { priceType: 'MKT', limitPrice: null };
        }
        const factor = bufferPct.div(100);
        if (side === 'BUY') {
            const raw = ltp.mul(new Decimal(1).plus(factor));
            return { priceType: 'LMT', limitPrice: roundToTickSize(raw, tickSize, 'UP') };
        }
        else {
            const raw = Decimal.max(tickSize, ltp.mul(new Decimal(1).minus(factor)));
            return { priceType: 'LMT', limitPrice: roundToTickSize(raw, tickSize, 'DOWN') };
        }
    }
    async executePaperFill(internalOrderId, req) {
        const fillPrice = roundToTickSize(req.referenceOptionLtp, req.contract.tickSize, 'NEAREST');
        const simOrderId = `PAPER-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        const now = new Date();
        await prisma.$transaction([
            prisma.orders.update({
                where: { id: internalOrderId },
                data: {
                    brokerOrderId: simOrderId,
                    status: 'COMPLETE',
                    filledQuantity: req.quantity,
                    pendingQuantity: 0,
                    averageFillPrice: fillPrice.toFixed(4),
                },
            }),
            prisma.orderFills.create({
                data: {
                    orderId: internalOrderId,
                    brokerTradeId: `PAPER-FILL-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
                    fillQuantity: req.quantity,
                    fillPrice: fillPrice.toFixed(4),
                    fillTimestamp: now,
                    isSimulated: true,
                },
            }),
        ]);
        await auditLogger.log('SUCCESS', 'FILL', `[PAPER SIMULATED] ${req.side} ${req.contract.tradingSymbol} qty=${req.quantity} filled @ ₹${fillPrice.toFixed(2)}`, { internalOrderId, simOrderId, purpose: req.purpose });
        return {
            internalOrderId,
            brokerOrderId: simOrderId,
            status: 'COMPLETE',
            requestedQuantity: req.quantity,
            filledQuantity: req.quantity,
            pendingQuantity: 0,
            averageFillPrice: fillPrice,
            isSimulated: true,
        };
    }
    async reconcileAfterTimeout(internalOrderId, uid, actid, jKey, remarksTag, tradingSymbol, requestedQuantity) {
        try {
            const orderBook = await this.brokerClient.getOrderBook(uid, jKey);
            const matched = orderBook.find((o) => o.remarks === remarksTag && o.tsym === tradingSymbol);
            if (matched) {
                await prisma.orders.update({
                    where: { id: internalOrderId },
                    data: { brokerOrderId: matched.norenordno },
                });
                await auditLogger.log('INFO', 'RECONCILIATION', `Found timed-out order in broker OrderBook: ${matched.norenordno} (status=${matched.status})`, { internalOrderId, brokerOrderId: matched.norenordno });
                return this.verifyOrderExecution(internalOrderId, matched.norenordno, uid, actid, jKey, requestedQuantity);
            }
            await prisma.orders.update({
                where: { id: internalOrderId },
                data: {
                    status: 'FAILED',
                    rejectionReason: 'Order timed out and was not found in broker OrderBook.',
                },
            });
            return {
                internalOrderId,
                brokerOrderId: null,
                status: 'FAILED',
                requestedQuantity,
                filledQuantity: 0,
                pendingQuantity: requestedQuantity,
                averageFillPrice: null,
                isSimulated: false,
                rejectionReason: 'Order timed out and was not found in broker OrderBook.',
            };
        }
        catch (err) {
            const msg = `Timeout reconciliation failed: ${err instanceof Error ? err.message : String(err)}`;
            await auditLogger.recordRiskEvent('ORDER_TIMEOUT_UNRESOLVED', 'CRITICAL', msg, { internalOrderId });
            return {
                internalOrderId,
                brokerOrderId: null,
                status: 'TIMEOUT_RECONCILING',
                requestedQuantity,
                filledQuantity: 0,
                pendingQuantity: requestedQuantity,
                averageFillPrice: null,
                isSimulated: false,
                rejectionReason: msg,
            };
        }
    }
    /**
     * Verifies actual order status and fills from broker OrderBook + TradeBook.
     */
    async verifyOrderExecution(internalOrderId, brokerOrderId, uid, actid, jKey, requestedQuantity) {
        const orderBook = await this.brokerClient.getOrderBook(uid, jKey);
        const tradeBook = await this.brokerClient.getTradeBook(uid, actid, jKey);
        const obItem = orderBook.find((o) => o.norenordno === brokerOrderId);
        const fills = tradeBook.filter((t) => t.norenordno === brokerOrderId);
        // Record individual verified fills idempotently
        for (const f of fills) {
            const fillQty = Number(f.flqty);
            const fillPrc = new Decimal(f.flprc);
            const tradeId = f.flid ?? `${brokerOrderId}-${fillQty}-${f.flprc}`;
            if (fillQty > 0 && fillPrc.gt(0)) {
                await prisma.orderFills.upsert({
                    where: { brokerTradeId: tradeId },
                    create: {
                        orderId: internalOrderId,
                        brokerTradeId: tradeId,
                        fillQuantity: fillQty,
                        fillPrice: fillPrc.toFixed(4),
                        fillTimestamp: new Date(),
                        isSimulated: false,
                    },
                    update: {},
                });
            }
        }
        const weighted = calculateWeightedAveragePrice(fills.map((f) => ({ quantity: Number(f.flqty), price: f.flprc })));
        const obFilled = obItem?.fillshares ? Number(obItem.fillshares) : 0;
        const filledQuantity = Math.max(weighted.totalQty, obFilled);
        const pendingQuantity = Math.max(0, requestedQuantity - filledQuantity);
        let avgFillPrice = null;
        if (weighted.totalQty > 0) {
            avgFillPrice = weighted.weightedAvgPrice;
        }
        else if (obItem?.avgprc && Number(obItem.avgprc) > 0) {
            avgFillPrice = new Decimal(obItem.avgprc);
        }
        let status = obItem ? mapBrokerStatus(obItem.status) : 'PENDING';
        if (filledQuantity > 0 && filledQuantity < requestedQuantity && status !== 'CANCELLED' && status !== 'REJECTED') {
            status = 'PARTIALLY_FILLED';
        }
        else if (filledQuantity >= requestedQuantity && requestedQuantity > 0) {
            status = 'COMPLETE';
        }
        const rejectionReason = obItem?.rejreason || undefined;
        await prisma.orders.update({
            where: { id: internalOrderId },
            data: {
                status,
                filledQuantity,
                pendingQuantity,
                averageFillPrice: avgFillPrice ? avgFillPrice.toFixed(4) : null,
                rejectionReason: rejectionReason ?? null,
            },
        });
        await auditLogger.log(status === 'COMPLETE' ? 'SUCCESS' : status === 'REJECTED' ? 'ERROR' : 'INFO', 'ORDER', `Verified order ${brokerOrderId}: status=${status}, filled=${filledQuantity}/${requestedQuantity}, avgPrc=${avgFillPrice?.toFixed(2) ?? 'N/A'}`, { internalOrderId, brokerOrderId, rejectionReason });
        return {
            internalOrderId,
            brokerOrderId,
            status,
            requestedQuantity,
            filledQuantity,
            pendingQuantity,
            averageFillPrice: avgFillPrice,
            isSimulated: false,
            rejectionReason,
        };
    }
}
//# sourceMappingURL=orderEngine.js.map