import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Decimal } from '../src/utils/decimal.js';
import { VerifiedOptionContract } from '../src/services/market/instrumentMaster.js';
import { IBrokerClient, ZebuApiError } from '../src/services/zebu/types.js';
import { ZebuAccountService } from '../src/services/zebu/service.js';

// Mock Prisma & auditLogger so execution/reconciliation tests run fast & deterministically without a live DB
const ordersStore = new Map<string, Record<string, unknown>>();
const fillsStore = new Map<string, Record<string, unknown>>();
let positionsStore: Array<Record<string, unknown>> = [];
let strategyStateStore: Record<string, unknown> = {
  strategyId: 'SENSEX_MOMENTUM_V1',
  reconciliationRequired: false,
  reconciliationMessage: null,
  status: 'WAITING_FOR_SIGNAL',
};

vi.mock('../src/db/prisma.js', () => ({
  prisma: {
    orders: {
      findUnique: vi.fn(async ({ where }: { where: { idempotencyKey?: string; id?: string } }) => {
        if (where.idempotencyKey) {
          for (const o of ordersStore.values()) {
            if (o.idempotencyKey === where.idempotencyKey) return o;
          }
          return null;
        }
        return where.id ? ordersStore.get(where.id) ?? null : null;
      }),
      findMany: vi.fn(async () => Array.from(ordersStore.values())),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const id = `ord_${ordersStore.size + 1}`;
        const row = { id, ...data };
        ordersStore.set(id, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const prev = ordersStore.get(where.id) ?? { id: where.id };
        const next = { ...prev, ...data };
        ordersStore.set(where.id, next);
        return next;
      }),
    },
    orderFills: {
      upsert: vi.fn(async ({ where, create }: { where: { brokerTradeId: string }; create: Record<string, unknown> }) => {
        if (!fillsStore.has(where.brokerTradeId)) {
          fillsStore.set(where.brokerTradeId, create);
        }
        return fillsStore.get(where.brokerTradeId);
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        fillsStore.set(String(data.brokerTradeId ?? fillsStore.size), data);
        return data;
      }),
    },
    positions: {
      findMany: vi.fn(async () => positionsStore),
    },
    strategyConfigurations: {
      findUnique: vi.fn(async () => ({ strategyId: 'SENSEX_MOMENTUM_V1', tradingMode: 'LIVE_AUTO' })),
    },
    strategyState: {
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        strategyStateStore = { ...strategyStateStore, ...data };
        return { count: 1 };
      }),
    },
    executionLogs: { create: vi.fn(async () => ({ id: 'log_1', createdAt: new Date() })) },
    riskEvents: { create: vi.fn(async () => ({ id: 'risk_1' })) },
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}));

import { OrderExecutionEngine } from '../src/services/execution/orderEngine.js';
import { ReconciliationService } from '../src/services/execution/reconciliation.js';

function makeMockBroker(overrides: Partial<IBrokerClient> = {}): IBrokerClient {
  return {
    quickAuth: vi.fn(),
    getUserDetails: vi.fn(),
    getLimits: vi.fn(),
    searchScrip: vi.fn(),
    getSecurityInfo: vi.fn(),
    getOptionChain: vi.fn(),
    getQuotes: vi.fn(),
    getTPSeries: vi.fn(),
    placeOrder: vi.fn(async () => ({ stat: 'Ok', norenordno: 'ZEBU_ORD_100' })),
    cancelOrder: vi.fn(),
    getOrderBook: vi.fn(async () => []),
    getSingleOrderHistory: vi.fn(async () => []),
    getTradeBook: vi.fn(async () => []),
    getPositionBook: vi.fn(async () => []),
    ...overrides,
  };
}

function makeMockAccount(): ZebuAccountService {
  return {
    getActiveSession: vi.fn(() => ({
      sessionId: 'sess_1',
      clientId: 'Z123',
      accountId: 'Z123',
      brokerName: 'ZEBU_MYNT',
      sessionToken: 'valid-token',
      enabledExchanges: ['BSE', 'BFO'],
      availableProductTypes: ['M', 'I'],
      availableMargin: new Decimal('500000'),
      connectionStatus: 'CONNECTED',
      authenticatedAt: new Date(),
      lastVerifiedAt: new Date(),
    })),
    markAuthenticationRequired: vi.fn(),
  } as unknown as ZebuAccountService;
}

const sampleContract: VerifiedOptionContract = {
  id: 'c_1',
  underlying: 'SENSEX',
  exchange: 'BFO',
  token: '844001',
  tradingSymbol: 'SENSEX26D1284400CE',
  optionType: 'CE',
  strike: 84400,
  expiryDate: '2026-12-12',
  isWeekly: true,
  lotSize: 20,
  tickSize: new Decimal('0.05'),
  isEnabled: true,
  verifiedAt: new Date(),
};

describe('Order Execution & Reconciliation Integration Tests', () => {
  beforeEach(() => {
    ordersStore.clear();
    fillsStore.clear();
    positionsStore = [];
    strategyStateStore = {
      strategyId: 'SENSEX_MOMENTUM_V1',
      reconciliationRequired: false,
      reconciliationMessage: null,
      status: 'WAITING_FOR_SIGNAL',
    };
  });

  it('tracks rejected order cleanly without assuming fill', async () => {
    const broker = makeMockBroker({
      placeOrder: vi.fn(async () => ({ stat: 'Not_Ok', emsg: 'Insufficient Margin' })),
    });
    const engine = new OrderExecutionEngine(broker, makeMockAccount());

    const res = await engine.submitAndVerifyOrder({
      idempotencyKey: 'KEY_REJECT_1',
      tradingDayId: 'day_1',
      tradingDate: '2026-12-10',
      tradingMode: 'LIVE_AUTO',
      contract: sampleContract,
      side: 'BUY',
      quantity: 20,
      referenceOptionLtp: new Decimal('300'),
      productType: 'M',
      executionPolicy: 'MARKETABLE_LIMIT_WITH_MARKET_FALLBACK',
      marketableLimitBufferPct: new Decimal('1'),
      purpose: 'ENTRY',
    });

    expect(res.status).toBe('REJECTED');
    expect(res.filledQuantity).toBe(0);
    expect(res.rejectionReason).toContain('Insufficient Margin');
  });

  it('verifies partial fill weighted average from TradeBook and blocks duplicate idempotency requests', async () => {
    const broker = makeMockBroker({
      placeOrder: vi.fn(async () => ({ stat: 'Ok', norenordno: 'ZEBU_PARTIAL_1' })),
      getOrderBook: vi.fn(async () => [
        {
          norenordno: 'ZEBU_PARTIAL_1',
          exch: 'BFO',
          tsym: 'SENSEX26D1284400CE',
          qty: '40',
          fillshares: '20',
          avgprc: '302.50',
          trantype: 'B',
          status: 'OPEN',
        },
      ]),
      getTradeBook: vi.fn(async () => [
        {
          norenordno: 'ZEBU_PARTIAL_1',
          flid: 'FILL_1',
          exch: 'BFO',
          tsym: 'SENSEX26D1284400CE',
          trantype: 'B',
          flqty: '10',
          flprc: '300.00',
        },
        {
          norenordno: 'ZEBU_PARTIAL_1',
          flid: 'FILL_2',
          exch: 'BFO',
          tsym: 'SENSEX26D1284400CE',
          trantype: 'B',
          flqty: '10',
          flprc: '305.00',
        },
      ]),
    });

    const engine = new OrderExecutionEngine(broker, makeMockAccount());

    const first = await engine.submitAndVerifyOrder({
      idempotencyKey: 'KEY_PARTIAL_1',
      tradingDayId: 'day_1',
      tradingDate: '2026-12-10',
      tradingMode: 'LIVE_AUTO',
      contract: sampleContract,
      side: 'BUY',
      quantity: 40,
      referenceOptionLtp: new Decimal('300'),
      productType: 'M',
      executionPolicy: 'MARKETABLE_LIMIT_WITH_MARKET_FALLBACK',
      marketableLimitBufferPct: new Decimal('1'),
      purpose: 'ENTRY',
    });

    expect(first.status).toBe('PARTIALLY_FILLED');
    expect(first.filledQuantity).toBe(20);
    expect(first.pendingQuantity).toBe(20);
    expect(first.averageFillPrice?.toFixed(2)).toBe('302.50');

    // Duplicate request with same idempotencyKey must NOT call placeOrder again
    const duplicate = await engine.submitAndVerifyOrder({
      idempotencyKey: 'KEY_PARTIAL_1',
      tradingDayId: 'day_1',
      tradingDate: '2026-12-10',
      tradingMode: 'LIVE_AUTO',
      contract: sampleContract,
      side: 'BUY',
      quantity: 40,
      referenceOptionLtp: new Decimal('300'),
      productType: 'M',
      executionPolicy: 'MARKETABLE_LIMIT_WITH_MARKET_FALLBACK',
      marketableLimitBufferPct: new Decimal('1'),
      purpose: 'ENTRY',
    });

    expect(broker.placeOrder).toHaveBeenCalledTimes(1);
    expect(duplicate.brokerOrderId).toBe('ZEBU_PARTIAL_1');
  });

  it('reconciles broker OrderBook on network timeout instead of blindly retrying', async () => {
    const broker = makeMockBroker({
      placeOrder: vi.fn(async () => {
        throw new ZebuApiError('Timed out', 'TIMEOUT');
      }),
      getOrderBook: vi.fn(async () => [
        {
          norenordno: 'ZEBU_RECOVERED_99',
          exch: 'BFO',
          tsym: 'SENSEX26D1284400CE',
          qty: '20',
          fillshares: '20',
          avgprc: '310.00',
          trantype: 'B',
          status: 'COMPLETE',
          remarks: 'SX_ord_1',
        },
      ]),
      getTradeBook: vi.fn(async () => [
        {
          norenordno: 'ZEBU_RECOVERED_99',
          flid: 'FILL_99',
          exch: 'BFO',
          tsym: 'SENSEX26D1284400CE',
          trantype: 'B',
          flqty: '20',
          flprc: '310.00',
        },
      ]),
    });

    const engine = new OrderExecutionEngine(broker, makeMockAccount());
    const res = await engine.submitAndVerifyOrder({
      idempotencyKey: 'KEY_TIMEOUT_1',
      tradingDayId: 'day_1',
      tradingDate: '2026-12-10',
      tradingMode: 'LIVE_AUTO',
      contract: sampleContract,
      side: 'BUY',
      quantity: 20,
      referenceOptionLtp: new Decimal('310'),
      productType: 'M',
      executionPolicy: 'MARKETABLE_LIMIT_WITH_MARKET_FALLBACK',
      marketableLimitBufferPct: new Decimal('1'),
      purpose: 'ENTRY',
    });

    expect(broker.placeOrder).toHaveBeenCalledTimes(1);
    expect(res.brokerOrderId).toBe('ZEBU_RECOVERED_99');
    expect(res.status).toBe('COMPLETE');
    expect(res.filledQuantity).toBe(20);
  });

  it('recovers matching open position on restart and freezes trading on position mismatch', async () => {
    // 1. Matching open position on restart
    positionsStore = [
      {
        id: 'pos_1',
        tradingSymbol: 'SENSEX26D1284400CE',
        openQuantity: 20,
        isOpen: true,
        isSimulated: false,
      },
    ];

    const matchingBroker = makeMockBroker({
      getPositionBook: vi.fn(async () => [
        {
          exch: 'BFO',
          tsym: 'SENSEX26D1284400CE',
          token: '844001',
          prd: 'M',
          netqty: '20',
        },
      ]),
    });

    const reconOk = new ReconciliationService(matchingBroker, makeMockAccount());
    const okSummary = await reconOk.reconcile('2026-12-10');
    expect(okSummary.healthy).toBe(true);
    expect(okSummary.restoredPositionId).toBe('pos_1');

    // 2. Position mismatch (broker has 40, local has 20) -> must freeze new entries
    const mismatchBroker = makeMockBroker({
      getPositionBook: vi.fn(async () => [
        {
          exch: 'BFO',
          tsym: 'SENSEX26D1284400CE',
          token: '844001',
          prd: 'M',
          netqty: '40',
        },
      ]),
    });

    const reconBad = new ReconciliationService(mismatchBroker, makeMockAccount());
    const badSummary = await reconBad.reconcile('2026-12-10');
    expect(badSummary.healthy).toBe(false);
    expect(badSummary.mismatches.length).toBeGreaterThan(0);
    expect(strategyStateStore.reconciliationRequired).toBe(true);
    expect(strategyStateStore.status).toBe('RECONCILIATION_REQUIRED');
  });
});
