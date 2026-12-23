import { describe, expect, it, vi } from 'vitest';
import { OrderExecutionEngine } from '../src/services/execution/orderEngine.js';
import { BrokerOrderRateLimiter } from '../src/services/execution/orderRateLimiter.js';
import { VerifiedOptionContract } from '../src/services/market/instrumentMaster.js';
import { IBrokerClient } from '../src/services/zebu/types.js';
import { Decimal } from '../src/utils/decimal.js';

vi.mock('../src/services/audit/auditLogger.js', () => ({
  auditLogger: {
    log: vi.fn(async () => {}),
    recordRiskEvent: vi.fn(async () => {}),
  },
}));

const sampleContract: VerifiedOptionContract = {
  underlying: 'SENSEX',
  exchange: 'BFO',
  token: '825851',
  tradingSymbol: 'SENSEX26D1784500PE',
  optionType: 'PE',
  strike: 84500,
  expiryDate: '2026-12-17',
  isWeekly: true,
  lotSize: 20,
  freezeQty: 1000,
  tickSize: new Decimal('0.05'),
  isEnabled: true,
  verifiedAt: new Date(),
};

describe('Strict < 10 Orders/Sec Rate Limiter & Zebu MYNT Resting SL Sync', () => {
  it('enforces strictly < 10 orders per rolling 1-second window even under concurrent burst', async () => {
    // Use 200ms window with max 4 calls (equivalent ratio, fast deterministic test)
    const limiter = new BrokerOrderRateLimiter(4, 30, 200);
    const acquiredAt: number[] = [];

    await Promise.all(
      Array.from({ length: 9 }, async () => {
        await limiter.acquire();
        acquiredAt.push(Date.now());
      })
    );

    expect(acquiredAt).toHaveLength(9);
    // Verify no 200ms rolling window ever exceeded 4 calls
    for (let i = 0; i < acquiredAt.length; i++) {
      const inWindow = acquiredAt.filter((t) => t >= acquiredAt[i] && t < acquiredAt[i] + 190);
      expect(inWindow.length).toBeLessThanOrEqual(4);
    }
    // Also reject invalid config >= 10/sec
    expect(() => new BrokerOrderRateLimiter(10, 100, 1000)).toThrow();
  });

  it('places freeze-sliced SL-LMT orders on MYNT at entry, modifies them to Breakeven, and cancels all before 3:15 PM exit', async () => {
    const placed: Array<Record<string, unknown>> = [];
    const modified: Array<Record<string, unknown>> = [];
    const cancelled: string[] = [];
    let orderCounter = 100;
    let activePendingOrders: Array<{
      norenordno: string;
      exch: string;
      tsym: string;
      qty: string;
      trantype: 'B' | 'S';
      status: string;
      prd: string;
    }> = [];

    const mockBroker = {
      placeOrder: vi.fn(async (p) => {
        const id = `ORD_${++orderCounter}`;
        placed.push(p as unknown as Record<string, unknown>);
        activePendingOrders.push({
          norenordno: id,
          exch: p.exch,
          tsym: p.tsym,
          qty: p.qty,
          trantype: p.trantype,
          status: 'TRIGGER_PENDING',
          prd: p.prd,
        });
        return { stat: 'Ok' as const, norenordno: id };
      }),
      modifyOrder: vi.fn(async (p) => {
        modified.push(p as unknown as Record<string, unknown>);
        return { stat: 'Ok' as const, result: p.norenordno };
      }),
      cancelOrder: vi.fn(async (_uid, ordno) => {
        cancelled.push(ordno);
        activePendingOrders = activePendingOrders.filter((o) => o.norenordno !== ordno);
        return { stat: 'Ok' as const, result: ordno };
      }),
      getOrderBook: vi.fn(async () => activePendingOrders),
      getPositionBook: vi.fn(async () => [
        {
          exch: 'BFO',
          tsym: 'SENSEX26D1784500PE',
          token: '825851',
          prd: 'M',
          netqty: '2400',
          daysellavgprc: '0.00',
        },
      ]),
    } as unknown as IBrokerClient;

    const mockAccount = {
      getActiveSession: () => ({
        clientId: '47000S30',
        accountId: '47000S30',
        sessionToken: 'TOK_TEST',
      }),
    } as never;

    const engine = new OrderExecutionEngine(mockBroker, mockAccount);

    // 1. Entry filled 2,400 qty @ ₹500 -> Initial SL = ₹250.00
    const slPlaced = await engine.placeBrokerStopLossOrders({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_test_123456',
      contract: sampleContract,
      quantity: 2400,
      stopLossTriggerPrice: new Decimal('250.00'),
      productType: 'M',
      slBufferPct: new Decimal('2'),
    });

    expect(slPlaced.failedSlices).toBe(0);
    expect(slPlaced.placedOrderIds).toHaveLength(3); // 1000, 1000, 400
    expect(placed.map((p) => p.qty)).toEqual(['1000', '1000', '400']);
    for (const p of placed) {
      expect(p.prctyp).toBe('SL-LMT');
      expect(p.trantype).toBe('S');
      expect(p.trgprc).toBe('250.00'); // Initial SL (-50%): trigger at exact SL
      expect(p.prc).toBe('245.00'); // Initial SL (-50%): limit 5 points below trigger (inner side)
    }

    // 2. +30% Breakeven activated -> modify all 3 MYNT SL-LMT orders to Entry ₹500.00
    const beMod = await engine.modifyBrokerStopLossToBreakeven({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_test_123456',
      contract: sampleContract,
      openQuantity: 2400,
      breakevenPrice: new Decimal('500.00'),
      productType: 'M',
      slBufferPct: new Decimal('2'),
    });

    expect(beMod.modifiedCount).toBe(3);
    expect(beMod.failedCount).toBe(0);
    expect(modified).toHaveLength(3);
    for (const m of modified) {
      expect(m.prctyp).toBe('SL-LMT');
      expect(m.trgprc).toBe('505.00'); // always 5 points above limit
      expect(m.prc).toBe('500.00'); // exact website Breakeven SL
    }

    // 3. Before 3:15 PM exit -> cancel ALL 3 MYNT SL-LMT orders and confirm 0 pending + live netqty=2400
    const preExit = await engine.cancelAllBrokerStopLossOrders({
      tradingMode: 'LIVE_AUTO',
      exchange: 'BFO',
      tradingSymbol: 'SENSEX26D1784500PE',
    });

    expect(preExit.cancelledCount).toBe(3);
    expect(preExit.remainingPendingCount).toBe(0);
    expect(preExit.brokerNetQty).toBe(2400);
    expect(cancelled).toHaveLength(3);
  });

  it('idempotently places ONLY missing MYNT SL-LMT delta when delayed LMT BUY fills arrive', async () => {
    const placedQtys: string[] = [];
    let ordId = 500;
    const orderBook: Array<{
      norenordno: string;
      exch: string;
      tsym: string;
      qty: string;
      trantype: 'B' | 'S';
      status: string;
      prd: string;
    }> = [
      { norenordno: 'SL_1', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'S', status: 'TRIGGER_PENDING', prd: 'M' },
      { norenordno: 'SL_2', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '520', trantype: 'S', status: 'TRIGGER_PENDING', prd: 'M' },
    ];

    const mockBroker = {
      placeOrder: vi.fn(async (p) => {
        const id = `ORD_${++ordId}`;
        placedQtys.push(p.qty);
        orderBook.push({
          norenordno: id,
          exch: p.exch,
          tsym: p.tsym,
          qty: p.qty,
          trantype: p.trantype,
          status: 'TRIGGER_PENDING',
          prd: p.prd,
        });
        return { stat: 'Ok' as const, norenordno: id };
      }),
      getOrderBook: vi.fn(async () => orderBook),
    } as unknown as IBrokerClient;

    const mockAccount = {
      getActiveSession: () => ({ clientId: '47000S30', accountId: '47000S30', sessionToken: 'TOK_TEST' }),
    } as never;

    const engine = new OrderExecutionEngine(mockBroker, mockAccount);

    // 1,520 already covered -> delayed fills bring total to 3,520 -> should place ONLY 2,000 (2 x 1000)
    const first = await engine.ensureBrokerStopLossCoverage({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_delayed_1',
      contract: sampleContract,
      targetQuantity: 3520,
      stopLossTriggerPrice: new Decimal('237.50'),
      breakevenActivated: false,
      productType: 'M',
    });

    expect(first.alreadyCovered).toBe(1520);
    expect(first.newlyPlacedOrders).toBe(2);
    expect(first.failedSlices).toBe(0);
    expect(placedQtys).toEqual(['1000', '1000']);

    // Second call with same 3,520 target -> 100% already covered -> places 0 orders (idempotent!)
    const second = await engine.ensureBrokerStopLossCoverage({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_delayed_1',
      contract: sampleContract,
      targetQuantity: 3520,
      stopLossTriggerPrice: new Decimal('237.50'),
      breakevenActivated: false,
      productType: 'M',
    });

    expect(second.alreadyCovered).toBe(3520);
    expect(second.newlyPlacedOrders).toBe(0);
  });

  it('cancels both pending SELL/SL orders and unfilled OPEN BUY slices when SL or exit triggers', async () => {
    const cancelledIds: string[] = [];
    const orderBook: Array<{
      norenordno: string;
      exch: string;
      tsym: string;
      qty: string;
      trantype: 'B' | 'S';
      status: string;
      prd: string;
    }> = [
      { norenordno: 'SL_1', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'S', status: 'TRIGGER_PENDING', prd: 'M' },
      { norenordno: 'BUY_OPEN_1', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'B', status: 'OPEN', prd: 'M' },
      { norenordno: 'BUY_OPEN_2', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '500', trantype: 'B', status: 'OPEN', prd: 'M' },
      { norenordno: 'OTHER_LEG_BUY', exch: 'BFO', tsym: 'SENSEX26D1784400PE', qty: '1000', trantype: 'B', status: 'OPEN', prd: 'M' },
    ];

    const mockBroker = {
      getOrderBook: vi.fn(async () => orderBook),
      getPositionBook: vi.fn(async () => [
        { exch: 'BFO', tsym: 'SENSEX26D1784500PE', netqty: '0', daysellavgprc: '250.00' },
      ]),
      cancelOrder: vi.fn(async (_uid: string, norenordno: string) => {
        cancelledIds.push(norenordno);
        const target = orderBook.find((o) => o.norenordno === norenordno);
        if (target) target.status = 'CANCELED';
        return { stat: 'Ok' as const, result: norenordno };
      }),
    } as unknown as IBrokerClient;

    const mockAccount = {
      getActiveSession: () => ({ clientId: '47000S30', accountId: '47000S30', sessionToken: 'TOK_TEST' }),
    } as never;

    const engine = new OrderExecutionEngine(mockBroker, mockAccount);

    // 1. Exiting 84500PE cancels its SL_1 AND both unfilled BUY slices (BUY_OPEN_1, BUY_OPEN_2), leaving OTHER_LEG_BUY untouched
    const res = await engine.cancelAllBrokerStopLossOrders({
      tradingMode: 'LIVE_AUTO',
      exchange: 'BFO',
      tradingSymbol: 'SENSEX26D1784500PE',
    });

    expect(res.cancelledCount).toBe(1);
    expect(res.cancelledBuyCount).toBe(2);
    expect(res.remainingPendingCount).toBe(0);
    expect(res.brokerNetQty).toBe(0);
    expect(cancelledIds).toEqual(['SL_1', 'BUY_OPEN_1', 'BUY_OPEN_2']);

    // 2. Cancelling 0%-filled sibling leg's pending BUY slices cancels OTHER_LEG_BUY
    const siblingCancel = await engine.cancelPendingBrokerBuyOrders({
      tradingMode: 'LIVE_AUTO',
      exchange: 'BFO',
      tradingSymbol: 'SENSEX26D1784400PE',
    });

    expect(siblingCancel.cancelledBuyCount).toBe(1);
    expect(cancelledIds).toContain('OTHER_LEG_BUY');
  });

  it('fetches exact Zebu PositionBook rpnl and Limits brokerage instead of local estimates in LIVE mode', async () => {
    const mockBroker = {
      getPositionBook: vi.fn(async () => [
        {
          exch: 'BFO',
          tsym: 'SENSEX26D2483400PE',
          token: '824476',
          prd: 'M',
          netqty: '0',
          daybuyqty: '7800',
          daysellqty: '7800',
          daybuyamt: '4997850.00',
          daysellamt: '2467344.00',
          daybuyavgprc: '640.75',
          daysellavgprc: '316.33',
          rpnl: '-2530506.00',
        },
      ]),
      getLimits: vi.fn(async () => ({
        stat: 'Ok' as const,
        brokerage: '52996.29',
        brkage_d_m: '52996.29',
      })),
    } as unknown as IBrokerClient;

    const mockAccount = {
      getActiveSession: () => ({ clientId: '47000S30', accountId: '47000S30', sessionToken: 'TOK_TEST' }),
    } as never;

    const engine = new OrderExecutionEngine(mockBroker, mockAccount);

    const res = await engine.fetchBrokerRealizedLegFinancials({
      tradingMode: 'LIVE_AUTO',
      tradingDate: '2026-12-18',
      positionId: 'pos_live_1',
      exchange: 'BFO',
      tradingSymbol: 'SENSEX26D2483400PE',
      fallbackEntryPrice: new Decimal('640.75'),
      fallbackExitPrice: new Decimal('316.33'),
      quantity: 7800,
    });

    expect(res.source).toBe('ZEBU_LIVE');
    expect(res.grossPnl.toFixed(2)).toBe('-2530506.00');
    expect(res.charges.toFixed(2)).toBe('0.00');
    expect(res.exitPrice.toFixed(4)).toBe('316.3262');
  });

  it('clamps SL placement to live broker netqty, skips during active exit, and guards BE SL-LMT trigger below LTP', async () => {
    // 1. Clamps to broker netqty (e.g. local target=2000, broker holds 1000, 1000 SL already active -> 0 new SL orders!)
    const placedExcess: string[] = [];
    const mockBroker1 = {
      placeOrder: vi.fn(async (p) => {
        placedExcess.push(p.qty);
        return { stat: 'Ok' as const, norenordno: 'SL_X' };
      }),
      getOrderBook: vi.fn(async () => [
        { norenordno: 'SL_1', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'S', prctyp: 'SL-LMT', status: 'TRIGGER_PENDING', prd: 'M' },
      ]),
      getPositionBook: vi.fn(async () => [
        { exch: 'BFO', tsym: 'SENSEX26D1784500PE', netqty: '1000', lp: '550.00' },
      ]),
    } as unknown as IBrokerClient;

    const mockAccount = {
      getActiveSession: () => ({ clientId: '47000S30', accountId: '47000S30', sessionToken: 'TOK_TEST' }),
    } as never;

    const engine1 = new OrderExecutionEngine(mockBroker1, mockAccount);
    const cov = await engine1.ensureBrokerStopLossCoverage({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_clamp_1',
      contract: sampleContract,
      targetQuantity: 2000,
      stopLossTriggerPrice: new Decimal('250.00'),
      breakevenActivated: false,
      productType: 'M',
    });
    expect(cov.alreadyCovered).toBe(1000);
    expect(cov.newlyPlacedOrders).toBe(0);
    expect(placedExcess).toEqual([]);

    // 2. Blocks placing new SL if an active non-SL SELL exit order is already open
    const mockBroker2 = {
      placeOrder: vi.fn(async () => ({ stat: 'Ok' as const, norenordno: 'SL_SHOULD_NOT_FIRE' })),
      getOrderBook: vi.fn(async () => [
        { norenordno: 'EXIT_1', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'S', prctyp: 'MKT', status: 'OPEN', prd: 'M' },
      ]),
      getPositionBook: vi.fn(async () => [
        { exch: 'BFO', tsym: 'SENSEX26D1784500PE', netqty: '1000', lp: '550.00' },
      ]),
    } as unknown as IBrokerClient;
    const engine2 = new OrderExecutionEngine(mockBroker2, mockAccount);
    const covExit = await engine2.ensureBrokerStopLossCoverage({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_exit_active',
      contract: sampleContract,
      targetQuantity: 1000,
      stopLossTriggerPrice: new Decimal('250.00'),
      breakevenActivated: false,
      productType: 'M',
    });
    expect(covExit.newlyPlacedOrders).toBe(0);
    expect(mockBroker2.placeOrder).not.toHaveBeenCalled();

    // 3. Breakeven SL-LMT: Entry ₹500, standard BE would use trg=₹505, but if promoted OTM LTP is ₹503,
    // tightens trigger below LTP (₹502.90) with limit ₹500.00 so Zebu never rejects trg > LTP
    const modCalls: Array<Record<string, unknown>> = [];
    const mockBroker3 = {
      getOrderBook: vi.fn(async () => [
        { norenordno: 'SL_1', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'S', prctyp: 'SL-LMT', trgprc: '250.00', prc: '245.00', status: 'TRIGGER_PENDING', prd: 'M' },
      ]),
      getPositionBook: vi.fn(async () => [
        { exch: 'BFO', tsym: 'SENSEX26D1784500PE', netqty: '1000', lp: '503.00' },
      ]),
      modifyOrder: vi.fn(async (p) => {
        modCalls.push(p as unknown as Record<string, unknown>);
        return { stat: 'Ok' as const, result: p.norenordno };
      }),
    } as unknown as IBrokerClient;
    const engine3 = new OrderExecutionEngine(mockBroker3, mockAccount);
    const beGuard = await engine3.modifyBrokerStopLossToBreakeven({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_be_ltp_guard',
      contract: sampleContract,
      openQuantity: 1000,
      breakevenPrice: new Decimal('500.00'),
      productType: 'M',
      currentOptionLtp: new Decimal('503.00'),
    });
    expect(beGuard.modifiedCount).toBe(1);
    expect(beGuard.failedCount).toBe(0);
    expect(modCalls[0]?.trgprc).toBe('502.90');
    expect(modCalls[0]?.prc).toBe('500.00');

    // 4. If LTP already fell <= Entry ₹498, skips invalid ModifyOrder cleanly (0 rejections)
    const modInvalidCalls: Array<Record<string, unknown>> = [];
    const mockBroker4 = {
      getOrderBook: vi.fn(async () => [
        { norenordno: 'SL_1', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'S', prctyp: 'SL-LMT', trgprc: '250.00', prc: '245.00', status: 'TRIGGER_PENDING', prd: 'M' },
      ]),
      getPositionBook: vi.fn(async () => [
        { exch: 'BFO', tsym: 'SENSEX26D1784500PE', netqty: '1000', lp: '498.00' },
      ]),
      modifyOrder: vi.fn(async (p) => {
        modInvalidCalls.push(p as unknown as Record<string, unknown>);
        return { stat: 'Ok' as const, result: p.norenordno };
      }),
    } as unknown as IBrokerClient;
    const engine4 = new OrderExecutionEngine(mockBroker4, mockAccount);
    const beSkip = await engine4.modifyBrokerStopLossToBreakeven({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_be_ltp_below',
      contract: sampleContract,
      openQuantity: 1000,
      breakevenPrice: new Decimal('500.00'),
      productType: 'M',
      currentOptionLtp: new Decimal('498.00'),
    });
    expect(beSkip.modifiedCount).toBe(0);
    expect(beSkip.failedCount).toBe(0);
    expect(modInvalidCalls).toHaveLength(0);
  });

  it('waits until no pending BUY remains, places SL only once per quantity, and never re-sends manually removed Initial or Breakeven SL', async () => {
    const orderBook: Array<{
      norenordno: string;
      exch: string;
      tsym: string;
      qty: string;
      trantype: 'B' | 'S';
      prctyp: string;
      trgprc?: string;
      prc?: string;
      status: string;
      prd: string;
    }> = [
      { norenordno: 'BUY_1', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'B', prctyp: 'LMT', status: 'COMPLETE', prd: 'M' },
      { norenordno: 'BUY_2', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '500', trantype: 'B', prctyp: 'LMT', status: 'OPEN', prd: 'M' },
    ];
    const placedQtys: string[] = [];
    const modifiedIds: string[] = [];
    let slSeq = 1;

    const mockBroker = {
      placeOrder: vi.fn(async (p) => {
        const id = `SL_${slSeq++}`;
        placedQtys.push(p.qty);
        orderBook.push({
          norenordno: id,
          exch: p.exch,
          tsym: p.tsym,
          qty: p.qty,
          trantype: p.trantype,
          prctyp: p.prctyp,
          trgprc: p.trgprc,
          prc: p.prc,
          status: 'TRIGGER_PENDING',
          prd: p.prd,
        });
        return { stat: 'Ok' as const, norenordno: id };
      }),
      modifyOrder: vi.fn(async (p) => {
        modifiedIds.push(p.norenordno);
        const o = orderBook.find((x) => x.norenordno === p.norenordno);
        if (o) {
          o.trgprc = p.trgprc;
          o.prc = p.prc;
        }
        return { stat: 'Ok' as const, result: p.norenordno };
      }),
      getOrderBook: vi.fn(async () => orderBook),
      getPositionBook: vi.fn(async () => [
        { exch: 'BFO', tsym: 'SENSEX26D1784500PE', netqty: orderBook[1].status === 'COMPLETE' ? '1500' : '1000', lp: '650.00' },
      ]),
    } as unknown as IBrokerClient;

    const mockAccount = {
      getActiveSession: () => ({ clientId: '47000S30', accountId: '47000S30', sessionToken: 'TOK_TEST' }),
    } as never;

    const engine = new OrderExecutionEngine(mockBroker, mockAccount);

    // 1. BUY_2 is still OPEN -> must NOT place SL yet ("after no pending left")
    const whilePending = await engine.ensureBrokerStopLossCoverage({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_manual_rule_1',
      contract: sampleContract,
      targetQuantity: 1000,
      stopLossTriggerPrice: new Decimal('250.00'),
      breakevenActivated: false,
      productType: 'M',
    });
    expect(whilePending.newlyPlacedOrders).toBe(0);
    expect(placedQtys).toEqual([]);

    // 2. BUY_2 completes -> NO pending BUY left -> places 1 SL batch covering 1500 qty (1000 + 500)
    orderBook[1].status = 'COMPLETE';
    const afterSettled = await engine.ensureBrokerStopLossCoverage({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_manual_rule_1',
      contract: sampleContract,
      targetQuantity: 1500,
      stopLossTriggerPrice: new Decimal('250.00'),
      breakevenActivated: false,
      productType: 'M',
    });
    expect(afterSettled.newlyPlacedOrders).toBe(2);
    expect(placedQtys).toEqual(['1000', '500']);

    // 3. User manually removes/cancels SL_2 (500 qty) on MYNT website -> must NEVER re-send SL_2 again!
    const sl2 = orderBook.find((o) => o.norenordno === 'SL_2')!;
    sl2.status = 'CANCELED';

    const afterManualPartialCancel = await engine.ensureBrokerStopLossCoverage({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_manual_rule_1',
      contract: sampleContract,
      targetQuantity: 1500,
      stopLossTriggerPrice: new Decimal('250.00'),
      breakevenActivated: false,
      productType: 'M',
    });
    expect(afterManualPartialCancel.newlyPlacedOrders).toBe(0);
    expect(placedQtys).toEqual(['1000', '500']);

    // 4. +30% Breakeven activates -> modifies ONLY the remaining active SL_1 ONCE, does NOT recreate cancelled SL_2
    const be1 = await engine.modifyBrokerStopLossToBreakeven({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_manual_rule_1',
      contract: sampleContract,
      openQuantity: 1500,
      breakevenPrice: new Decimal('500.00'),
      productType: 'M',
      currentOptionLtp: new Decimal('650.00'),
    });
    expect(be1.modifiedCount).toBe(1);
    expect(modifiedIds).toEqual(['SL_1']);
    expect(placedQtys).toEqual(['1000', '500']);

    // 5. User manually removes Breakeven SL_1 on MYNT too -> neither BE nor reconciler re-sends ANY SL order!
    orderBook.find((o) => o.norenordno === 'SL_1')!.status = 'CANCELED';

    const be2 = await engine.modifyBrokerStopLossToBreakeven({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_manual_rule_1',
      contract: sampleContract,
      openQuantity: 1500,
      breakevenPrice: new Decimal('500.00'),
      productType: 'M',
      currentOptionLtp: new Decimal('650.00'),
    });
    const covAfterBeCancel = await engine.ensureBrokerStopLossCoverage({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_manual_rule_1',
      contract: sampleContract,
      targetQuantity: 1500,
      stopLossTriggerPrice: new Decimal('500.00'),
      breakevenActivated: true,
      productType: 'M',
    });
    expect(be2.modifiedCount).toBe(0);
    expect(covAfterBeCancel.newlyPlacedOrders).toBe(0);
    expect(modifiedIds).toEqual(['SL_1']);
    expect(placedQtys).toEqual(['1000', '500']);

    // 6. If ALL Initial SL orders were manually removed BEFORE Breakeven triggered, BE skips placing fresh MYNT orders
    const orderBook2 = [
      { norenordno: 'BUY_A', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'B' as const, prctyp: 'LMT', status: 'COMPLETE', prd: 'M' },
      { norenordno: 'SL_MANUAL_DEL', exch: 'BFO', tsym: 'SENSEX26D1784500PE', qty: '1000', trantype: 'S' as const, prctyp: 'SL-LMT', trgprc: '250.00', prc: '245.00', status: 'CANCELED', prd: 'M' },
    ];
    const mockBroker2 = {
      placeOrder: vi.fn(async () => ({ stat: 'Ok' as const, norenordno: 'SHOULD_NOT_PLACE' })),
      modifyOrder: vi.fn(async () => ({ stat: 'Ok' as const, result: 'SHOULD_NOT_MOD' })),
      getOrderBook: vi.fn(async () => orderBook2),
      getPositionBook: vi.fn(async () => [
        { exch: 'BFO', tsym: 'SENSEX26D1784500PE', netqty: '1000', lp: '650.00' },
      ]),
    } as unknown as IBrokerClient;
    const engine2 = new OrderExecutionEngine(mockBroker2, mockAccount);
    const beAfterAllManualDel = await engine2.modifyBrokerStopLossToBreakeven({
      tradingMode: 'LIVE_AUTO',
      positionId: 'pos_manual_rule_2',
      contract: sampleContract,
      openQuantity: 1000,
      breakevenPrice: new Decimal('500.00'),
      productType: 'M',
      currentOptionLtp: new Decimal('650.00'),
    });
    expect(beAfterAllManualDel.modifiedCount).toBe(0);
    expect(mockBroker2.placeOrder).not.toHaveBeenCalled();
    expect(mockBroker2.modifyOrder).not.toHaveBeenCalled();
  });
});
