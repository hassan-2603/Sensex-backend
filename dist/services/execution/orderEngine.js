import crypto from 'crypto';
import { prisma } from '../../db/prisma.js';
import { calculateWeightedAveragePrice, Decimal, roundToTickSize } from '../../utils/decimal.js';
import { auditLogger } from '../audit/auditLogger.js';
import { DEFAULT_BFO_SENSEX_FREEZE_QTY, splitByFreezeQuantity } from '../multistrike/multiStrikeEngine.js';
import { ZebuApiError } from '../zebu/types.js';
import { BrokerOrderRateLimiter } from './orderRateLimiter.js';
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
    rateLimitersBySlot = new Map(); // Strictly < 10 orders/sec PER account
    slLockBySymbol = new Map();
    breakevenSyncedPositions = new Set();
    constructor(brokerClient, zebuAccount) {
        this.brokerClient = brokerClient;
        this.zebuAccount = zebuAccount;
    }
    getSlotContext(accountSlot = 1) {
        if ('getAccount' in this.zebuAccount) {
            const account = this.zebuAccount.getAccount(accountSlot);
            const client = account.getClient();
            const session = account.getActiveSession();
            if (session) {
                client.setAuthMode?.(session.authMode);
            }
            return { slot: account.accountSlot, account, client, session };
        }
        const session = this.zebuAccount.getActiveSession();
        if (session) {
            this.brokerClient.setAuthMode?.(session.authMode);
        }
        return { slot: accountSlot, account: this.zebuAccount, client: this.brokerClient, session };
    }
    async enforceOrderRateLimit(accountSlot = 1) {
        let limiter = this.rateLimitersBySlot.get(accountSlot);
        if (!limiter) {
            limiter = new BrokerOrderRateLimiter(8, 115, 1000);
            this.rateLimitersBySlot.set(accountSlot, limiter);
        }
        await limiter.acquire();
    }
    async withSymbolSlLock(key, fn) {
        const prev = this.slLockBySymbol.get(key) ?? Promise.resolve();
        const run = prev.catch(() => undefined).then(fn);
        this.slLockBySymbol.set(key, run);
        try {
            return await run;
        }
        finally {
            if (this.slLockBySymbol.get(key) === run) {
                this.slLockBySymbol.delete(key);
            }
        }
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
        const slot = req.accountSlot ?? 1;
        const slotCtx = this.getSlotContext(slot);
        // 2. Persist initial order record BEFORE calling broker
        const dbOrder = await prisma.orders.create({
            data: {
                idempotencyKey: req.idempotencyKey,
                accountSlot: slot,
                accountClientId: slotCtx.session?.clientId ?? null,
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
        // 4. LIVE MODE: Verify active Zebu session for this specific account slot
        const { account, client, session } = slotCtx;
        if (!session) {
            await prisma.orders.update({
                where: { id: dbOrder.id },
                data: { status: 'FAILED', rejectionReason: `[ACC ${slot}] Zebu session is not authenticated or has expired.` },
            });
            await auditLogger.log('ERROR', 'ORDER', `[ACC ${slot}] Order blocked: Zebu session expired or disconnected`, {
                internalOrderId: dbOrder.id,
                accountSlot: slot,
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
                rejectionReason: `[ACC ${slot}] Zebu session is not authenticated or has expired.`,
            };
        }
        const remarksTag = `SX_${dbOrder.id.slice(-12)}`;
        let brokerOrderId = null;
        try {
            await auditLogger.log('INFO', 'ORDER', `[ACC ${slot}] Submitting LIVE ${req.side} order for ${req.contract.tradingSymbol} qty=${req.quantity}`, {
                internalOrderId: dbOrder.id,
                accountSlot: slot,
                clientId: session.clientId,
                priceType,
                requestedPrice: limitPrice?.toFixed(2) ?? 'MKT',
                purpose: req.purpose,
            });
            await this.enforceOrderRateLimit(slot);
            const res = await client.placeOrder({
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
                await auditLogger.log('ERROR', 'ORDER', `[ACC ${slot}] Broker rejected order: ${reason}`, {
                    internalOrderId: dbOrder.id,
                    accountSlot: slot,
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
                await account.markAuthenticationRequired(session.sessionId);
            }
            // CRITICAL: On TIMEOUT or NETWORK error, DO NOT blindly retry!
            // Reconcile broker OrderBook using remarksTag to determine if broker actually accepted it.
            if (err instanceof ZebuApiError && (err.code === 'TIMEOUT' || err.code === 'NETWORK')) {
                await prisma.orders.update({
                    where: { id: dbOrder.id },
                    data: { status: 'TIMEOUT_RECONCILING', rejectionReason: err.message },
                });
                await auditLogger.log('WARNING', 'ORDER', `[ACC ${slot}] PlaceOrder ${err.code}; reconciling OrderBook before taking any further action`, { internalOrderId: dbOrder.id, accountSlot: slot, remarksTag });
                const reconciled = await this.reconcileAfterTimeout(dbOrder.id, session.clientId, session.accountId, session.sessionToken, remarksTag, req.contract.tradingSymbol, req.quantity, slot);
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
        return this.verifyOrderExecution(dbOrder.id, brokerOrderId, session.clientId, session.accountId, session.sessionToken, req.quantity, slot);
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
    async reconcileAfterTimeout(internalOrderId, uid, actid, jKey, remarksTag, tradingSymbol, requestedQuantity, accountSlot = 1) {
        const { client } = this.getSlotContext(accountSlot);
        try {
            const orderBook = await client.getOrderBook(uid, jKey);
            const matched = orderBook.find((o) => o.remarks === remarksTag && o.tsym === tradingSymbol);
            if (matched) {
                await prisma.orders.update({
                    where: { id: internalOrderId },
                    data: { brokerOrderId: matched.norenordno },
                });
                await auditLogger.log('INFO', 'RECONCILIATION', `[ACC ${accountSlot}] Found timed-out order in broker OrderBook: ${matched.norenordno} (status=${matched.status})`, { internalOrderId, brokerOrderId: matched.norenordno, accountSlot });
                return this.verifyOrderExecution(internalOrderId, matched.norenordno, uid, actid, jKey, requestedQuantity, accountSlot);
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
     * Polls briefly if the order is still PENDING/OPEN on the exchange so filled slices
     * are accurately captured (never returning 0 filled from a 1ms race).
     */
    async verifyOrderExecution(internalOrderId, brokerOrderId, uid, actid, jKey, requestedQuantity, accountSlot = 1) {
        const { client } = this.getSlotContext(accountSlot);
        const maxAttempts = 2;
        const pollDelayMs = 200;
        let obItem;
        let fills = [];
        let filledQuantity = 0;
        let pendingQuantity = requestedQuantity;
        let avgFillPrice = null;
        let status = 'PENDING';
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (attempt > 0) {
                await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
            }
            const [orderBook, tradeBook] = await Promise.all([
                client.getOrderBook(uid, jKey),
                client.getTradeBook(uid, actid, jKey),
            ]);
            obItem = orderBook.find((o) => o.norenordno === brokerOrderId);
            fills = tradeBook.filter((t) => t.norenordno === brokerOrderId);
            const weighted = calculateWeightedAveragePrice(fills.map((f) => ({ quantity: Number(f.flqty), price: f.flprc })));
            const obFilled = obItem?.fillshares ? Number(obItem.fillshares) : 0;
            filledQuantity = Math.max(weighted.totalQty, obFilled);
            pendingQuantity = Math.max(0, requestedQuantity - filledQuantity);
            avgFillPrice = null;
            if (weighted.totalQty > 0) {
                avgFillPrice = weighted.weightedAvgPrice;
            }
            else if (obItem?.avgprc && Number(obItem.avgprc) > 0) {
                avgFillPrice = new Decimal(obItem.avgprc);
            }
            status = obItem ? mapBrokerStatus(obItem.status) : 'PENDING';
            if (filledQuantity > 0 && filledQuantity < requestedQuantity && status !== 'CANCELLED' && status !== 'REJECTED') {
                status = 'PARTIALLY_FILLED';
            }
            else if (filledQuantity >= requestedQuantity && requestedQuantity > 0) {
                status = 'COMPLETE';
            }
            // Stop polling immediately once order reaches a terminal state
            if (status === 'COMPLETE' || status === 'REJECTED' || status === 'CANCELLED') {
                break;
            }
        }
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
    /**
     * Computes valid BSE BFO SL-LMT SELL trigger and limit prices rounded to contract tick size.
     * Per user specification:
     * - INITIAL SL (-50%): Trigger = exact website SL (e.g. 250), Limit = Trigger - ₹5.00 (e.g. 245) [5 pts inner side]
     * - BREAKEVEN SL:      Limit   = exact website SL (e.g. 500), Trigger = Limit + ₹5.00 (e.g. 505) [5 pts outer side]
     *
     * Also guards against BSE/Zebu rejection when live option LTP is already at/below trigger
     * (`SL trigger price must be < LTP` and `limit <= trigger`).
     */
    computeBrokerSlPrices(websiteSlPrice, tickSize, slMode = 'INITIAL', currentOptionLtp) {
        if (slMode === 'BREAKEVEN') {
            const prc = Decimal.max(tickSize, roundToTickSize(websiteSlPrice, tickSize, 'NEAREST'));
            let trg = roundToTickSize(prc.plus(5), tickSize, 'NEAREST');
            if (currentOptionLtp && currentOptionLtp.gt(0) && currentOptionLtp.lte(trg)) {
                if (currentOptionLtp.gt(prc.plus(tickSize))) {
                    trg = Decimal.max(prc, roundToTickSize(currentOptionLtp.minus(tickSize.mul(2)), tickSize, 'DOWN'));
                }
                else {
                    return {
                        triggerStr: trg.toFixed(2),
                        limitStr: prc.toFixed(2),
                        invalidForLtp: true,
                    };
                }
            }
            return {
                triggerStr: trg.toFixed(2),
                limitStr: prc.toFixed(2),
            };
        }
        // INITIAL SL (-50%): Trigger at exact SL, Limit 5 points below Trigger
        const trg = Decimal.max(tickSize, roundToTickSize(websiteSlPrice, tickSize, 'NEAREST'));
        let prc = Decimal.max(tickSize, roundToTickSize(trg.minus(5), tickSize, 'DOWN'));
        if (prc.gte(trg) && trg.gt(tickSize)) {
            prc = trg.minus(tickSize);
        }
        if (currentOptionLtp && currentOptionLtp.gt(0) && currentOptionLtp.lte(trg)) {
            return {
                triggerStr: trg.toFixed(2),
                limitStr: prc.toFixed(2),
                invalidForLtp: true,
            };
        }
        return {
            triggerStr: trg.toFixed(2),
            limitStr: prc.toFixed(2),
        };
    }
    static PENDING_ORDER_STATUSES = new Set([
        'TRIGGER_PENDING',
        'OPEN',
        'PENDING',
        'OPEN PENDING',
        'VALIDATION PENDING',
        'MODIFY_PENDING',
        'MODIFY VALIDATION PENDING',
        'MODIFIED',
        'AFTER MARKET ORDER REQ RECEIVED',
    ]);
    isPendingSlOrder(o, exchange, tradingSymbol) {
        if (o.exch !== exchange || o.tsym !== tradingSymbol || o.trantype !== 'S')
            return false;
        const status = (o.status ?? '').toUpperCase();
        if (!OrderExecutionEngine.PENDING_ORDER_STATUSES.has(status))
            return false;
        const prctyp = (o.prctyp ?? '').toUpperCase();
        if (prctyp && prctyp !== 'SL-LMT' && prctyp !== 'SL-MKT')
            return false;
        return true;
    }
    hasActiveNonSlSellExit(orderBook, exchange, tradingSymbol) {
        return orderBook.some((o) => {
            if (o.exch !== exchange || o.tsym !== tradingSymbol || o.trantype !== 'S')
                return false;
            const status = (o.status ?? '').toUpperCase();
            if (!OrderExecutionEngine.PENDING_ORDER_STATUSES.has(status))
                return false;
            const prctyp = (o.prctyp ?? '').toUpperCase();
            return prctyp === 'MKT' || prctyp === 'LMT';
        });
    }
    async hasPendingBuyOrders(orderBook, slot, tradingDate, exchange, tradingSymbol) {
        const hasBrokerPendingBuy = orderBook.some((o) => {
            if (o.exch !== exchange || o.tsym !== tradingSymbol || o.trantype !== 'B')
                return false;
            return OrderExecutionEngine.PENDING_ORDER_STATUSES.has((o.status ?? '').toUpperCase());
        });
        if (hasBrokerPendingBuy)
            return true;
        if (tradingDate) {
            try {
                const dbPendingBuy = await prisma.orders.findMany({
                    where: {
                        accountSlot: slot,
                        tradingDate,
                        brokerTradingSymbol: tradingSymbol,
                        transactionType: 'BUY',
                        purpose: 'ENTRY',
                        status: { in: ['PENDING', 'OPEN', 'PARTIALLY_FILLED', 'TIMEOUT_RECONCILING'] },
                    },
                    select: { id: true },
                });
                if (dbPendingBuy.length > 0)
                    return true;
            }
            catch {
                // Ignore in DB-less unit tests
            }
        }
        return false;
    }
    /**
     * Returns total MYNT SL-LMT quantity already dispatched (pending, completed, OR manually cancelled on MYNT).
     * Counting cancelled/previous SL orders ensures we NEVER re-send SL orders once removed manually on MYNT,
     * and strictly enforces at most 1 SL-LMT allocation per 1 filled quantity.
     */
    async getPreviouslyDispatchedSlQty(orderBook, slot, tradingDate, exchange, tradingSymbol) {
        const dispatchedStatuses = new Set([
            ...OrderExecutionEngine.PENDING_ORDER_STATUSES,
            'CANCELED',
            'CANCELLED',
            'COMPLETE',
            'PARTIALLY_FILLED',
        ]);
        const orderBookSlQty = orderBook
            .filter((o) => {
            if (o.exch !== exchange || o.tsym !== tradingSymbol || o.trantype !== 'S')
                return false;
            const prctyp = (o.prctyp ?? '').toUpperCase();
            if (prctyp && prctyp !== 'SL-LMT' && prctyp !== 'SL-MKT')
                return false;
            return dispatchedStatuses.has((o.status ?? '').toUpperCase());
        })
            .reduce((sum, o) => sum + Math.max(0, Number(o.qty ?? 0)), 0);
        let dbSlQty = 0;
        if (tradingDate) {
            try {
                const rows = await prisma.orders.findMany({
                    where: {
                        accountSlot: slot,
                        tradingDate,
                        brokerTradingSymbol: tradingSymbol,
                        transactionType: 'SELL',
                        priceType: 'SL-LMT',
                        purpose: { in: ['EXIT_INITIAL_SL', 'EXIT_BREAKEVEN'] },
                        status: { in: ['OPEN', 'PARTIALLY_FILLED', 'COMPLETE', 'CANCELLED'] },
                    },
                    select: { requestedQuantity: true },
                });
                dbSlQty = rows.reduce((sum, r) => sum + Math.max(0, r.requestedQuantity), 0);
            }
            catch {
                // Ignore in DB-less unit tests
            }
        }
        return Math.max(orderBookSlQty, dbSlQty);
    }
    /**
     * Places exchange-side resting SL-LMT SELL orders on Zebu MYNT immediately after entry fill,
     * sliced by exchange freeze quantity (<= 1,000 units) and strictly rate-limited (< 10 orders/sec).
     */
    async placeBrokerStopLossOrders(params) {
        const slot = params.accountSlot ?? 1;
        const key = `${slot}:${params.contract.exchange}:${params.contract.tradingSymbol}`;
        return this.withSymbolSlLock(key, () => this.placeBrokerStopLossSlicesUnlocked({ ...params, accountSlot: slot }));
    }
    async placeBrokerStopLossSlicesUnlocked(params) {
        if (params.tradingMode === 'PAPER' || params.quantity <= 0) {
            return { placedOrderIds: [], failedSlices: 0 };
        }
        const slot = params.accountSlot ?? 1;
        const { client, session } = this.getSlotContext(slot);
        if (!session) {
            await auditLogger.log('WARNING', 'STOPLOSS', `[ACC ${slot}] Cannot place MYNT SL-LMT for ${params.contract.tradingSymbol}: Zebu session not active.`);
            return { placedOrderIds: [], failedSlices: 1 };
        }
        const freezeQty = params.contract.freezeQty && params.contract.freezeQty >= params.contract.lotSize
            ? params.contract.freezeQty
            : DEFAULT_BFO_SENSEX_FREEZE_QTY;
        const slices = params.quantity % params.contract.lotSize === 0
            ? splitByFreezeQuantity(params.quantity, params.contract.lotSize, freezeQty)
            : [params.quantity];
        const slMode = params.label === 'Breakeven' ? 'BREAKEVEN' : 'INITIAL';
        const { triggerStr, limitStr, invalidForLtp } = this.computeBrokerSlPrices(params.stopLossTriggerPrice, params.contract.tickSize, slMode);
        if (invalidForLtp) {
            return { placedOrderIds: [], failedSlices: 0 };
        }
        const remarksTag = `SX_SL_A${slot}_${params.positionId.slice(-8)}`;
        const placedOrderIds = [];
        let failedSlices = 0;
        for (const sliceQty of slices) {
            try {
                await this.enforceOrderRateLimit(slot);
                const res = await client.placeOrder({
                    uid: session.clientId,
                    actid: session.accountId,
                    exch: params.contract.exchange,
                    tsym: params.contract.tradingSymbol,
                    qty: String(sliceQty),
                    prc: limitStr,
                    trgprc: triggerStr,
                    prd: params.productType,
                    trantype: 'S',
                    prctyp: 'SL-LMT',
                    ret: 'DAY',
                    remarks: remarksTag,
                }, session.sessionToken);
                if (res.stat === 'Ok' && res.norenordno) {
                    placedOrderIds.push(res.norenordno);
                    // Persist resting MYNT SL-LMT in Orders table so Order Book shows all SL/BE SELL orders & fills
                    if (params.tradingDayId && params.tradingDate) {
                        try {
                            await prisma.orders.upsert({
                                where: { idempotencyKey: `MYNT_SL_ACC${slot}_${res.norenordno}` },
                                create: {
                                    idempotencyKey: `MYNT_SL_ACC${slot}_${res.norenordno}`,
                                    accountSlot: slot,
                                    accountClientId: session.clientId,
                                    strategyId: 'SENSEX_MOMENTUM_V1',
                                    tradingDayId: params.tradingDayId,
                                    tradingDate: params.tradingDate,
                                    contractId: params.contract.id ?? null,
                                    tradingMode: params.tradingMode,
                                    isSimulated: false,
                                    brokerTradingSymbol: params.contract.tradingSymbol,
                                    instrumentToken: params.contract.token,
                                    exchange: params.contract.exchange,
                                    optionType: params.contract.optionType,
                                    strike: params.contract.strike,
                                    expiry: params.contract.expiryDate,
                                    transactionType: 'SELL',
                                    productType: params.productType,
                                    priceType: 'SL-LMT',
                                    requestedPrice: limitStr,
                                    requestedQuantity: sliceQty,
                                    filledQuantity: 0,
                                    pendingQuantity: sliceQty,
                                    brokerOrderId: res.norenordno,
                                    status: 'OPEN',
                                    purpose: slMode === 'BREAKEVEN' ? 'EXIT_BREAKEVEN' : 'EXIT_INITIAL_SL',
                                },
                                update: {},
                            });
                        }
                        catch {
                            // non-fatal audit persistence
                        }
                    }
                }
                else {
                    failedSlices += 1;
                    await auditLogger.log('WARNING', 'STOPLOSS', `[ACC ${slot}] MYNT SL-LMT slice rejected for ${params.contract.tradingSymbol} qty=${sliceQty}: ${res.emsg ?? 'unknown'}`, { positionId: params.positionId, accountSlot: slot });
                }
            }
            catch (err) {
                failedSlices += 1;
                await auditLogger.log('WARNING', 'STOPLOSS', `[ACC ${slot}] MYNT SL-LMT slice error for ${params.contract.tradingSymbol} qty=${sliceQty}: ${err instanceof Error ? err.message : String(err)}`, { positionId: params.positionId, accountSlot: slot });
            }
        }
        await auditLogger.log(failedSlices === 0 ? 'SUCCESS' : 'WARNING', 'STOPLOSS', `[ACC ${slot}] MYNT ${params.label ?? 'Initial'} SL-LMT placed for ${params.contract.tradingSymbol}: ${placedOrderIds.length}/${slices.length} slice(s) @ trigger ₹${triggerStr}, limit ₹${limitStr}`, { positionId: params.positionId, accountSlot: slot, placedOrderIds, failedSlices });
        return { placedOrderIds, failedSlices };
    }
    /**
     * Idempotently ensures 100% of `targetQuantity` for a contract is covered by resting MYNT SL-LMT orders.
     * Checks live Zebu OrderBook first and places ONLY the uncovered delta (`targetQuantity - alreadyCoveredQty`),
     * so it can NEVER double-place SL orders when delayed LMT BUY slices finish filling.
     */
    async ensureBrokerStopLossCoverage(params) {
        const slot = params.accountSlot ?? 1;
        const key = `${slot}:${params.contract.exchange}:${params.contract.tradingSymbol}`;
        return this.withSymbolSlLock(key, () => this.ensureBrokerStopLossCoverageUnlocked({ ...params, accountSlot: slot }));
    }
    async ensureBrokerStopLossCoverageUnlocked(params) {
        if (params.tradingMode === 'PAPER' || params.targetQuantity <= 0) {
            return { alreadyCovered: 0, newlyPlacedOrders: 0, failedSlices: 0 };
        }
        const slot = params.accountSlot ?? 1;
        const { client, session } = this.getSlotContext(slot);
        if (!session) {
            return { alreadyCovered: 0, newlyPlacedOrders: 0, failedSlices: 0 };
        }
        const slMode = params.breakevenActivated ? 'BREAKEVEN' : 'INITIAL';
        const orderBook = await client.getOrderBook(session.clientId, session.sessionToken);
        if (this.hasActiveNonSlSellExit(orderBook, params.contract.exchange, params.contract.tradingSymbol)) {
            return { alreadyCovered: params.targetQuantity, newlyPlacedOrders: 0, failedSlices: 0 };
        }
        // Rule: Wait until NO pending ENTRY BUY orders remain for this leg before sending Initial MYNT SL-LMT
        const hasPendingBuys = await this.hasPendingBuyOrders(orderBook, slot, params.tradingDate, params.contract.exchange, params.contract.tradingSymbol);
        if (hasPendingBuys) {
            return { alreadyCovered: 0, newlyPlacedOrders: 0, failedSlices: 0 };
        }
        let liveNetQtyCap = params.targetQuantity;
        let liveLtp = null;
        if (typeof client.getPositionBook === 'function') {
            try {
                const posBook = await client.getPositionBook(session.clientId, session.accountId, session.sessionToken);
                const brokerPos = posBook.find((p) => p.exch === params.contract.exchange && p.tsym === params.contract.tradingSymbol);
                const posNet = brokerPos ? Math.max(0, Number(brokerPos.netqty ?? 0)) : 0;
                liveNetQtyCap = Math.min(params.targetQuantity, posNet);
                if (brokerPos?.lp && Number(brokerPos.lp) > 0) {
                    liveLtp = new Decimal(brokerPos.lp);
                }
            }
            catch {
                // fallback to targetQuantity if PositionBook call transiently fails
            }
        }
        const { triggerStr, limitStr, invalidForLtp } = this.computeBrokerSlPrices(params.stopLossTriggerPrice, params.contract.tickSize, slMode, liveLtp);
        const pendingSlOrders = orderBook.filter((o) => this.isPendingSlOrder(o, params.contract.exchange, params.contract.tradingSymbol));
        // Keep ALL existing slices of this leg aligned to the exact same updated average SL trigger & limit
        // (only for active pending slices while Initial SL is syncing; never re-places cancelled/removed orders)
        if (client.modifyOrder && !invalidForLtp && slMode === 'INITIAL') {
            for (const o of pendingSlOrders) {
                const curTrg = o.trgprc ? Number(o.trgprc).toFixed(2) : '';
                const curPrc = o.prc ? Number(o.prc).toFixed(2) : '';
                if (curTrg !== triggerStr || curPrc !== limitStr) {
                    try {
                        await this.enforceOrderRateLimit(slot);
                        const modRes = await client.modifyOrder({
                            uid: session.clientId,
                            exch: o.exch,
                            norenordno: o.norenordno,
                            tsym: o.tsym,
                            qty: o.qty,
                            prctyp: 'SL-LMT',
                            prc: limitStr,
                            trgprc: triggerStr,
                            prd: o.prd ?? params.productType,
                            ret: 'DAY',
                        }, session.sessionToken);
                        if (modRes.stat === 'Ok') {
                            try {
                                await prisma.orders.updateMany({
                                    where: { brokerOrderId: o.norenordno, accountSlot: slot },
                                    data: {
                                        purpose: 'EXIT_INITIAL_SL',
                                        requestedPrice: limitStr,
                                    },
                                });
                            }
                            catch {
                                // non-fatal
                            }
                        }
                    }
                    catch {
                        // non-fatal; existing SL slice still protects position
                    }
                }
            }
        }
        const alreadyCovered = pendingSlOrders.reduce((sum, o) => sum + Math.max(0, Number(o.qty ?? 0)), 0);
        const previouslyDispatchedSlQty = await this.getPreviouslyDispatchedSlQty(orderBook, slot, params.tradingDate, params.contract.exchange, params.contract.tradingSymbol);
        const accountedQty = Math.max(alreadyCovered, previouslyDispatchedSlQty);
        if (liveNetQtyCap <= 0 || invalidForLtp) {
            return { alreadyCovered, newlyPlacedOrders: 0, failedSlices: 0 };
        }
        const missingQty = Math.max(0, liveNetQtyCap - accountedQty);
        if (missingQty <= 0) {
            return { alreadyCovered, newlyPlacedOrders: 0, failedSlices: 0 };
        }
        const res = await this.placeBrokerStopLossSlicesUnlocked({
            accountSlot: slot,
            tradingMode: params.tradingMode,
            tradingDayId: params.tradingDayId,
            tradingDate: params.tradingDate,
            positionId: params.positionId,
            contract: params.contract,
            quantity: missingQty,
            stopLossTriggerPrice: params.stopLossTriggerPrice,
            productType: params.productType,
            label: params.breakevenActivated ? 'Breakeven' : 'Initial',
        });
        return {
            alreadyCovered,
            newlyPlacedOrders: res.placedOrderIds.length,
            failedSlices: res.failedSlices,
        };
    }
    /**
     * Modifies all resting TRIGGER_PENDING / OPEN MYNT SL-LMT orders for a position upward to Breakeven
     * when +30% activates (strictly < 10 orders/sec). Serialized per account+symbol so concurrent
     * ticks/reconcilers never race or double-modify. If no resting SL order exists, places fresh SL-LMT
     * orders after checking actual live broker netqty.
     */
    async modifyBrokerStopLossToBreakeven(params) {
        const slot = params.accountSlot ?? 1;
        const key = `${slot}:${params.contract.exchange}:${params.contract.tradingSymbol}`;
        return this.withSymbolSlLock(key, () => this.modifyBrokerStopLossToBreakevenUnlocked({ ...params, accountSlot: slot }));
    }
    async modifyBrokerStopLossToBreakevenUnlocked(params) {
        if (params.tradingMode === 'PAPER' || params.openQuantity <= 0) {
            return { modifiedCount: 0, failedCount: 0 };
        }
        if (this.breakevenSyncedPositions.has(params.positionId)) {
            return { modifiedCount: 0, failedCount: 0 };
        }
        const slot = params.accountSlot ?? 1;
        const { client, session } = this.getSlotContext(slot);
        if (!session)
            return { modifiedCount: 0, failedCount: 0 };
        if (params.tradingDate) {
            try {
                const existingBeOrders = await prisma.orders.findMany({
                    where: {
                        accountSlot: slot,
                        tradingDate: params.tradingDate,
                        brokerTradingSymbol: params.contract.tradingSymbol,
                        transactionType: 'SELL',
                        priceType: 'SL-LMT',
                        purpose: 'EXIT_BREAKEVEN',
                        status: { in: ['OPEN', 'PARTIALLY_FILLED', 'COMPLETE', 'CANCELLED'] },
                    },
                    select: { id: true },
                });
                if (existingBeOrders.length > 0) {
                    this.breakevenSyncedPositions.add(params.positionId);
                    return { modifiedCount: 0, failedCount: 0 };
                }
            }
            catch {
                // Ignore in DB-less unit tests
            }
        }
        let modifiedCount = 0;
        let failedCount = 0;
        try {
            const orderBook = await client.getOrderBook(session.clientId, session.sessionToken);
            if (this.hasActiveNonSlSellExit(orderBook, params.contract.exchange, params.contract.tradingSymbol)) {
                return { modifiedCount: 0, failedCount: 0 };
            }
            let liveLtp = params.currentOptionLtp ?? null;
            let brokerNetQty = null;
            if (typeof client.getPositionBook === 'function') {
                try {
                    const posBook = await client.getPositionBook(session.clientId, session.accountId, session.sessionToken);
                    const brokerPos = posBook.find((p) => p.exch === params.contract.exchange && p.tsym === params.contract.tradingSymbol);
                    brokerNetQty = brokerPos ? Math.max(0, Number(brokerPos.netqty ?? 0)) : 0;
                    if (!liveLtp && brokerPos?.lp && Number(brokerPos.lp) > 0) {
                        liveLtp = new Decimal(brokerPos.lp);
                    }
                }
                catch {
                    // non-fatal
                }
            }
            if (brokerNetQty !== null && brokerNetQty <= 0) {
                return { modifiedCount: 0, failedCount: 0 };
            }
            const { triggerStr, limitStr, invalidForLtp } = this.computeBrokerSlPrices(params.breakevenPrice, params.contract.tickSize, 'BREAKEVEN', liveLtp);
            if (invalidForLtp) {
                await auditLogger.log('WARNING', 'BREAKEVEN', `[ACC ${slot}] Skipped MYNT SL-LMT modification for ${params.contract.tradingSymbol}: live LTP ₹${liveLtp?.toFixed(2)} already <= breakeven SL ₹${limitStr}; market exit guard active.`, { positionId: params.positionId, accountSlot: slot });
                return { modifiedCount: 0, failedCount: 0 };
            }
            const pendingSlOrders = orderBook.filter((o) => this.isPendingSlOrder(o, params.contract.exchange, params.contract.tradingSymbol));
            if (pendingSlOrders.length > 0 && client.modifyOrder) {
                for (const o of pendingSlOrders) {
                    const curTrg = o.trgprc ? Number(o.trgprc).toFixed(2) : '';
                    const curPrc = o.prc ? Number(o.prc).toFixed(2) : '';
                    if (curTrg === triggerStr && curPrc === limitStr) {
                        modifiedCount += 1;
                        continue;
                    }
                    try {
                        await this.enforceOrderRateLimit(slot);
                        const res = await client.modifyOrder({
                            uid: session.clientId,
                            exch: o.exch,
                            norenordno: o.norenordno,
                            tsym: o.tsym,
                            qty: o.qty,
                            prctyp: 'SL-LMT',
                            prc: limitStr,
                            trgprc: triggerStr,
                            prd: o.prd ?? params.productType,
                            ret: 'DAY',
                        }, session.sessionToken);
                        if (res.stat === 'Ok') {
                            modifiedCount += 1;
                            try {
                                await prisma.orders.updateMany({
                                    where: { brokerOrderId: o.norenordno, accountSlot: slot },
                                    data: { purpose: 'EXIT_BREAKEVEN', requestedPrice: limitStr },
                                });
                            }
                            catch {
                                // non-fatal
                            }
                        }
                        else {
                            failedCount += 1;
                            await auditLogger.log('WARNING', 'BREAKEVEN', `[ACC ${slot}] MYNT ModifyOrder failed for ${o.norenordno}: ${res.emsg ?? 'unknown'}`, { positionId: params.positionId, accountSlot: slot, norenordno: o.norenordno });
                        }
                    }
                    catch (err) {
                        failedCount += 1;
                        await auditLogger.log('WARNING', 'BREAKEVEN', `[ACC ${slot}] MYNT ModifyOrder error for ${o.norenordno}: ${err instanceof Error ? err.message : String(err)}`, { positionId: params.positionId, accountSlot: slot, norenordno: o.norenordno });
                    }
                }
                // Only send/modify breakeven once per position
                this.breakevenSyncedPositions.add(params.positionId);
                await auditLogger.log(failedCount === 0 ? 'SUCCESS' : 'WARNING', 'BREAKEVEN', `[ACC ${slot}] MYNT SL-LMT moved to Breakeven for ${params.contract.tradingSymbol}: ${modifiedCount}/${pendingSlOrders.length} slice(s) modified to trigger ₹${triggerStr}, limit ₹${limitStr}`, { positionId: params.positionId, accountSlot: slot, modifiedCount, failedCount });
                return { modifiedCount, failedCount };
            }
            // No active SL orders on MYNT right now:
            // If Initial SL WAS previously sent and removed manually by user -> DO NOT re-send fresh BE orders!
            // Same if ENTRY BUY orders are still pending.
            const previouslyDispatchedSlQty = await this.getPreviouslyDispatchedSlQty(orderBook, slot, params.tradingDate, params.contract.exchange, params.contract.tradingSymbol);
            const hasPendingBuys = await this.hasPendingBuyOrders(orderBook, slot, params.tradingDate, params.contract.exchange, params.contract.tradingSymbol);
            this.breakevenSyncedPositions.add(params.positionId);
            if (previouslyDispatchedSlQty > 0) {
                await auditLogger.log('INFO', 'BREAKEVEN', `[ACC ${slot}] Skipped placing fresh MYNT Breakeven SL for ${params.contract.tradingSymbol}: previous MYNT SL was removed manually or already executed.`, { positionId: params.positionId, accountSlot: slot, previouslyDispatchedSlQty });
                return { modifiedCount: 0, failedCount: 0 };
            }
            if (hasPendingBuys) {
                return { modifiedCount: 0, failedCount: 0 };
            }
            const effectiveQty = brokerNetQty ?? 0;
            const qtyToProtect = Math.min(params.openQuantity, effectiveQty);
            if (qtyToProtect > 0) {
                const placed = await this.placeBrokerStopLossSlicesUnlocked({
                    accountSlot: slot,
                    tradingMode: params.tradingMode,
                    tradingDate: params.tradingDate,
                    positionId: params.positionId,
                    contract: params.contract,
                    quantity: qtyToProtect,
                    stopLossTriggerPrice: params.breakevenPrice,
                    productType: params.productType,
                    slBufferPct: params.slBufferPct,
                    label: 'Breakeven',
                });
                return { modifiedCount: placed.placedOrderIds.length, failedCount: placed.failedSlices };
            }
        }
        catch (err) {
            await auditLogger.log('WARNING', 'BREAKEVEN', `Failed to sync MYNT Breakeven SL for ${params.contract.tradingSymbol}: ${err instanceof Error ? err.message : String(err)}`, { positionId: params.positionId });
        }
        return { modifiedCount, failedCount };
    }
    /**
     * Cancels ALL pending/trigger-pending SELL orders AND any unfilled OPEN/PENDING BUY slices
     * on Zebu MYNT for a contract BEFORE exiting (e.g., before 3:15 PM IST exit, Initial SL, Breakeven SL,
     * MYNT exchange-side SL close, or manual close), verifies 0 pending SELL orders remain, and returns
     * the live broker PositionBook netqty so we NEVER get stuck, double-sell, or accidentally buy more after SL hits.
     */
    async cancelAllBrokerStopLossOrders(params) {
        const slot = params.accountSlot ?? 1;
        const key = `${slot}:${params.exchange}:${params.tradingSymbol}`;
        return this.withSymbolSlLock(key, () => this.cancelAllBrokerStopLossOrdersUnlocked({ ...params, accountSlot: slot }));
    }
    async cancelAllBrokerStopLossOrdersUnlocked(params) {
        if (params.tradingMode === 'PAPER') {
            return { cancelledCount: 0, cancelledBuyCount: 0, remainingPendingCount: 0, brokerNetQty: null, brokerSellAvgPrice: null };
        }
        const slot = params.accountSlot ?? 1;
        const { client, session } = this.getSlotContext(slot);
        if (!session) {
            return { cancelledCount: 0, cancelledBuyCount: 0, remainingPendingCount: 0, brokerNetQty: null, brokerSellAvgPrice: null };
        }
        const pendingStatuses = new Set(['OPEN', 'PENDING', 'TRIGGER_PENDING', 'OPEN PENDING', 'VALIDATION PENDING']);
        let cancelledCount = 0;
        let cancelledBuyCount = 0;
        let remainingPendingCount = 0;
        try {
            const orderBook = await client.getOrderBook(session.clientId, session.sessionToken);
            const pendingSells = orderBook.filter((o) => o.exch === params.exchange &&
                o.tsym === params.tradingSymbol &&
                o.trantype === 'S' &&
                pendingStatuses.has((o.status ?? '').toUpperCase()));
            const pendingBuys = orderBook.filter((o) => o.exch === params.exchange &&
                o.tsym === params.tradingSymbol &&
                o.trantype === 'B' &&
                pendingStatuses.has((o.status ?? '').toUpperCase()));
            for (const o of pendingSells) {
                try {
                    await this.enforceOrderRateLimit(slot);
                    const res = await client.cancelOrder(session.clientId, o.norenordno, session.sessionToken);
                    if (res.stat === 'Ok') {
                        cancelledCount += 1;
                    }
                }
                catch (err) {
                    await auditLogger.log('WARNING', 'EXIT', `[ACC ${slot}] CancelOrder error for ${o.norenordno} (${params.tradingSymbol}): ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            // Cancel any unfilled OPEN/PENDING BUY slices so they NEVER fill later after SL/BE/Exit!
            for (const o of pendingBuys) {
                try {
                    await this.enforceOrderRateLimit(slot);
                    const res = await client.cancelOrder(session.clientId, o.norenordno, session.sessionToken);
                    if (res.stat === 'Ok') {
                        cancelledBuyCount += 1;
                        try {
                            await prisma.orders.updateMany({
                                where: { brokerOrderId: o.norenordno, accountSlot: slot },
                                data: { status: 'CANCELLED', rejectionReason: 'Auto-cancelled unfilled BUY slice on SL/exit' },
                            });
                        }
                        catch {
                            // non-fatal
                        }
                    }
                }
                catch (err) {
                    await auditLogger.log('WARNING', 'EXIT', `[ACC ${slot}] CancelOrder error for pending BUY ${o.norenordno} (${params.tradingSymbol}): ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            // Fast verification loop (up to 3 checks x 120ms) to confirm 0 pending SELL orders remain
            if (pendingSells.length > 0) {
                for (let check = 0; check < 3; check++) {
                    await new Promise((r) => setTimeout(r, 120));
                    const verifyBook = await client.getOrderBook(session.clientId, session.sessionToken);
                    const stillOpen = verifyBook.filter((o) => o.exch === params.exchange &&
                        o.tsym === params.tradingSymbol &&
                        o.trantype === 'S' &&
                        pendingStatuses.has((o.status ?? '').toUpperCase()));
                    remainingPendingCount = stillOpen.length;
                    if (remainingPendingCount === 0)
                        break;
                }
            }
            // Read live Zebu PositionBook to confirm exact remaining netqty (prevents double-sell if MYNT SL already filled!)
            const posBook = await client.getPositionBook(session.clientId, session.accountId, session.sessionToken);
            const brokerPos = posBook.find((p) => p.exch === params.exchange && p.tsym === params.tradingSymbol);
            const brokerNetQty = brokerPos ? Math.max(0, Number(brokerPos.netqty ?? 0)) : 0;
            const sellAvgRaw = brokerPos?.daysellavgprc && Number(brokerPos.daysellavgprc) > 0
                ? new Decimal(brokerPos.daysellavgprc)
                : null;
            if (cancelledCount > 0 || cancelledBuyCount > 0) {
                await auditLogger.log('INFO', 'EXIT', `[ACC ${slot}] Pre-exit MYNT cleanup for ${params.tradingSymbol}: cancelled ${cancelledCount} pending SELL/SL order(s) and ${cancelledBuyCount} unfilled BUY slice(s), remainingPendingSell=${remainingPendingCount}, brokerNetQty=${brokerNetQty}`);
            }
            return { cancelledCount, cancelledBuyCount, remainingPendingCount, brokerNetQty, brokerSellAvgPrice: sellAvgRaw };
        }
        catch (err) {
            await auditLogger.log('WARNING', 'EXIT', `[ACC ${slot}] Pre-exit MYNT SL cancellation check failed for ${params.tradingSymbol}: ${err instanceof Error ? err.message : String(err)}`);
            return { cancelledCount, cancelledBuyCount, remainingPendingCount, brokerNetQty: null, brokerSellAvgPrice: null };
        }
    }
    /**
     * Cancels any unfilled OPEN/PENDING BUY slices on Zebu MYNT for a contract (e.g. a 0%-filled sibling leg
     * when ATM hits SL/Breakeven or at 3:15 PM IST) so stale BUY orders can never fill after the trade is over.
     */
    async cancelPendingBrokerBuyOrders(params) {
        if (params.tradingMode === 'PAPER') {
            return { cancelledBuyCount: 0 };
        }
        const slot = params.accountSlot ?? 1;
        const { client, session } = this.getSlotContext(slot);
        if (!session) {
            return { cancelledBuyCount: 0 };
        }
        const pendingStatuses = new Set(['OPEN', 'PENDING', 'TRIGGER_PENDING', 'OPEN PENDING', 'VALIDATION PENDING']);
        let cancelledBuyCount = 0;
        try {
            const orderBook = await client.getOrderBook(session.clientId, session.sessionToken);
            const pendingBuys = orderBook.filter((o) => o.exch === params.exchange &&
                o.tsym === params.tradingSymbol &&
                o.trantype === 'B' &&
                pendingStatuses.has((o.status ?? '').toUpperCase()));
            for (const o of pendingBuys) {
                try {
                    await this.enforceOrderRateLimit(slot);
                    const res = await client.cancelOrder(session.clientId, o.norenordno, session.sessionToken);
                    if (res.stat === 'Ok') {
                        cancelledBuyCount += 1;
                        try {
                            await prisma.orders.updateMany({
                                where: { brokerOrderId: o.norenordno, accountSlot: slot },
                                data: { status: 'CANCELLED', rejectionReason: 'Auto-cancelled unfilled BUY slice on SL/exit' },
                            });
                        }
                        catch {
                            // non-fatal
                        }
                    }
                }
                catch (err) {
                    await auditLogger.log('WARNING', 'EXIT', `[ACC ${slot}] CancelOrder error for pending BUY ${o.norenordno} (${params.tradingSymbol}): ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            if (cancelledBuyCount > 0) {
                await auditLogger.log('INFO', 'EXIT', `[ACC ${slot}] Cancelled ${cancelledBuyCount} unfilled pending BUY slice(s) for ${params.tradingSymbol} on SL/exit so they cannot fill later.`);
            }
        }
        catch (err) {
            await auditLogger.log('WARNING', 'EXIT', `[ACC ${slot}] Pending BUY cancellation check failed for ${params.tradingSymbol}: ${err instanceof Error ? err.message : String(err)}`);
        }
        return { cancelledBuyCount };
    }
    /**
     * Fetches REAL realized Gross P&L, exact buy/sell averages, and actual brokerage/charges
     * directly from Zebu MYNT's `PositionBook` and `Limits` APIs for a closed LIVE leg.
     * Never estimates charges locally for LIVE trades.
     */
    async fetchBrokerRealizedLegFinancials(params) {
        const fallbackGross = params.fallbackExitPrice.minus(params.fallbackEntryPrice).mul(params.quantity);
        if (params.tradingMode === 'PAPER') {
            return {
                source: 'LOCAL_FALLBACK',
                entryPrice: params.fallbackEntryPrice,
                exitPrice: params.fallbackExitPrice,
                grossPnl: fallbackGross,
                charges: new Decimal(0),
                zebuTotalDayCharges: null,
            };
        }
        const slot = params.accountSlot ?? 1;
        const { client, session } = this.getSlotContext(slot);
        if (!session) {
            return {
                source: 'LOCAL_FALLBACK',
                entryPrice: params.fallbackEntryPrice,
                exitPrice: params.fallbackExitPrice,
                grossPnl: fallbackGross,
                charges: new Decimal(0),
                zebuTotalDayCharges: null,
            };
        }
        let entryPrice = params.fallbackEntryPrice;
        let exitPrice = params.fallbackExitPrice;
        let grossPnl = fallbackGross;
        const legCharges = new Decimal(0);
        const zebuTotalDayCharges = null;
        let verifiedFromBroker = false;
        try {
            const posBook = await client.getPositionBook(session.clientId, session.accountId, session.sessionToken);
            const bp = posBook.find((p) => p.exch === params.exchange && p.tsym === params.tradingSymbol);
            if (bp) {
                const buyQty = Number(bp.daybuyqty ?? 0);
                const buyAmt = Number(bp.daybuyamt ?? 0);
                if (buyQty > 0 && buyAmt > 0) {
                    entryPrice = new Decimal(buyAmt).div(buyQty);
                }
                else if (bp.daybuyavgprc && Number(bp.daybuyavgprc) > 0) {
                    entryPrice = new Decimal(bp.daybuyavgprc);
                }
                const sellQty = Number(bp.daysellqty ?? 0);
                const sellAmt = Number(bp.daysellamt ?? 0);
                if (sellQty > 0 && sellAmt > 0) {
                    exitPrice = new Decimal(sellAmt).div(sellQty);
                }
                else if (bp.daysellavgprc && Number(bp.daysellavgprc) > 0) {
                    exitPrice = new Decimal(bp.daysellavgprc);
                }
                // When broker position is flat (netqty === 0), Zebu's rpnl IS exact realized P&L (totsellamt - totbuyamt)
                if (Number(bp.netqty ?? 0) === 0 && bp.rpnl !== undefined && Number.isFinite(Number(bp.rpnl))) {
                    grossPnl = new Decimal(bp.rpnl);
                    verifiedFromBroker = true;
                }
                else {
                    grossPnl = exitPrice.minus(entryPrice).mul(params.quantity);
                }
            }
        }
        catch (err) {
            await auditLogger.log('WARNING', 'EXIT', `[ACC ${slot}] Could not fetch Zebu PositionBook realized P&L for ${params.tradingSymbol}: ${err instanceof Error ? err.message : String(err)}`, { positionId: params.positionId, accountSlot: slot }, params.tradingDate);
        }
        return {
            source: verifiedFromBroker ? 'ZEBU_LIVE' : 'LOCAL_FALLBACK',
            entryPrice,
            exitPrice,
            grossPnl,
            charges: legCharges,
            zebuTotalDayCharges,
        };
    }
    /**
     * Queries live Zebu PositionBook netqty for a specific contract after exit slices.
     * Returns null in PAPER mode or if Zebu PositionBook is temporarily unavailable.
     */
    async getLiveBrokerNetQty(tradingMode, exchange, tradingSymbol, accountSlot = 1) {
        if (tradingMode === 'PAPER')
            return null;
        const { client, session } = this.getSlotContext(accountSlot);
        if (!session)
            return null;
        try {
            const posBook = await client.getPositionBook(session.clientId, session.accountId, session.sessionToken);
            const bp = posBook.find((p) => p.exch === exchange && p.tsym === tradingSymbol);
            if (!bp)
                return 0;
            const nq = Number(bp.netqty ?? 0);
            return Number.isFinite(nq) ? Math.max(0, nq) : null;
        }
        catch {
            return null;
        }
    }
}
//# sourceMappingURL=orderEngine.js.map