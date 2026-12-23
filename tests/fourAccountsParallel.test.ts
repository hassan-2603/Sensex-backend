import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Decimal } from '../src/utils/decimal.js';
import { getIstDateString } from '../src/utils/time.js';
import { VerifiedOptionContract } from '../src/services/market/instrumentMaster.js';
import { IBrokerClient } from '../src/services/zebu/types.js';
import { ZebuAccountManager } from '../src/services/zebu/accountManager.js';
import { ZebuAccountService } from '../src/services/zebu/service.js';

// Stateful in-memory Prisma mock supporting all 4 independent account slots
const ordersStore = new Map<string, any>();
const fillsStore = new Map<string, any>();
const positionsStore = new Map<string, any>();
const dailyCapitalSnapshots = new Map<string, any>();
const capitalAudits: any[] = [];
const signalsStore = new Map<string, any>();

let strategyConfigRow: any = {
  strategyId: 'SENSEX_MOMENTUM_V1',
  tradingMode: 'LIVE_AUTO',
  parityStrikePolicy: 'FIXED_0915_ATM',
  parityPolicyConfirmed: true,
  lotSizeConfirmed: true,
  confirmedLotSize: 20,
  numberOfLots: 1,
  maxQuantityLimit: 2000,
  maxDailyLossLimit: '500000',
  maxOrderValueLimit: '5000000',
  productType: 'M',
  executionOrderPolicy: 'MARKET_ONLY',
  marketableLimitBufferPct: '2.0000',
  newEntriesEnabled: true,
  emergencyStopActive: false,
};

let strategyStateRow: any = {
  strategyId: 'SENSEX_MOMENTUM_V1',
  status: 'WAITING_FOR_SIGNAL',
  activePositionId: null,
  dailyLocked: false,
  reconciliationRequired: false,
  reconciliationMessage: null,
};

const TODAY_IST = getIstDateString(new Date());

const tradingDayRow: any = {
  id: 'tday_2026_12_22',
  tradingDate: TODAY_IST,
  parityLocked: true,
  parityStrike: 83500,
  parityExpiry: '2026-12-24',
  dayOpenSynthetic: '83500.00',
  ceTrigger: '83917.50',
  peTrigger: '83082.50',
};

const mockAuditLogs: any[] = [];
const mockRiskEvents: any[] = [];

vi.mock('../src/db/prisma.js', () => ({
  prisma: {
    orders: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.id) return ordersStore.get(where.id) ?? null;
        if (where.idempotencyKey) {
          for (const o of ordersStore.values()) {
            if (o.idempotencyKey === where.idempotencyKey) return o;
          }
          return null;
        }
        return null;
      }),
      findMany: vi.fn(async ({ where }: any = {}) => {
        return Array.from(ordersStore.values()).filter((o) => {
          if (where?.accountSlot !== undefined && o.accountSlot !== where.accountSlot) return false;
          if (where?.tradingDate !== undefined && o.tradingDate !== where.tradingDate) return false;
          if (where?.positionId !== undefined && o.positionId !== where.positionId) return false;
          if (where?.brokerTradingSymbol !== undefined && o.brokerTradingSymbol !== where.brokerTradingSymbol) return false;
          if (where?.transactionType !== undefined && o.transactionType !== where.transactionType) return false;
          if (where?.priceType !== undefined && o.priceType !== where.priceType) return false;
          if (where?.purpose?.in && !where.purpose.in.includes(o.purpose)) return false;
          if (where?.purpose !== undefined && typeof where.purpose === 'string' && o.purpose !== where.purpose) return false;
          if (where?.status?.in && !where.status.in.includes(o.status)) return false;
          return true;
        });
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        for (const [id, existing] of ordersStore.entries()) {
          if (where?.idempotencyKey && existing.idempotencyKey === where.idempotencyKey) {
            const next = { ...existing, ...update };
            ordersStore.set(id, next);
            return next;
          }
        }
        const id = `ord_${ordersStore.size + 1}`;
        const row = { id, submittedAt: new Date(), ...create };
        ordersStore.set(id, row);
        return row;
      }),
      create: vi.fn(async ({ data }: any) => {
        for (const existing of ordersStore.values()) {
          if (existing.idempotencyKey === data.idempotencyKey) {
            throw Object.assign(new Error('Unique constraint failed on idempotencyKey'), { code: 'P2002' });
          }
        }
        const id = `ord_${ordersStore.size + 1}`;
        const row = { id, submittedAt: new Date(), ...data };
        ordersStore.set(id, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const prev = ordersStore.get(where.id) ?? { id: where.id };
        const next = { ...prev, ...data };
        ordersStore.set(where.id, next);
        return next;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [id, row] of ordersStore.entries()) {
          if (where?.brokerOrderId && row.brokerOrderId !== where.brokerOrderId) continue;
          if (where?.accountSlot && row.accountSlot !== where.accountSlot) continue;
          ordersStore.set(id, { ...row, ...data });
          count++;
        }
        return { count };
      }),
    },
    orderFills: {
      upsert: vi.fn(async ({ where, create }: any) => {
        if (!fillsStore.has(where.brokerTradeId)) fillsStore.set(where.brokerTradeId, create);
        return fillsStore.get(where.brokerTradeId);
      }),
      create: vi.fn(async ({ data }: any) => {
        fillsStore.set(String(data.brokerTradeId ?? fillsStore.size), data);
        return data;
      }),
    },
    positions: {
      findMany: vi.fn(async ({ where }: any = {}) => {
        return Array.from(positionsStore.values()).filter((p) => {
          if (where?.isOpen !== undefined && p.isOpen !== where.isOpen) return false;
          if (where?.accountSlot !== undefined && p.accountSlot !== where.accountSlot) return false;
          if (where?.tradingDate !== undefined && p.tradingDate !== where.tradingDate) return false;
          if (where?.token !== undefined && p.token !== where.token) return false;
          if (where?.id?.not !== undefined && p.id === where.id.not) return false;
          return true;
        });
      }),
      findFirst: vi.fn(async ({ where }: any = {}) => {
        for (const p of positionsStore.values()) {
          if (where?.isOpen !== undefined && p.isOpen !== where.isOpen) continue;
          if (where?.accountSlot !== undefined && p.accountSlot !== where.accountSlot) continue;
          if (where?.tradingDate !== undefined && p.tradingDate !== where.tradingDate) continue;
          return p;
        }
        return null;
      }),
      findUnique: vi.fn(async ({ where }: any) => positionsStore.get(where.id) ?? null),
      create: vi.fn(async ({ data }: any) => {
        const id = `pos_${positionsStore.size + 1}`;
        const row = { id, openedAt: new Date(), contract: null, ...data };
        positionsStore.set(id, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const prev = positionsStore.get(where.id) ?? { id: where.id };
        const next = { ...prev, ...data };
        positionsStore.set(where.id, next);
        return next;
      }),
    },
    strategyConfigurations: {
      findUnique: vi.fn(async () => strategyConfigRow),
    },
    strategyState: {
      findUnique: vi.fn(async () => strategyStateRow),
      update: vi.fn(async ({ data }: any) => {
        strategyStateRow = { ...strategyStateRow, ...data };
        return strategyStateRow;
      }),
      updateMany: vi.fn(async ({ data }: any) => {
        strategyStateRow = { ...strategyStateRow, ...data };
        return { count: 1 };
      }),
    },
    tradingSignals: {
      findUnique: vi.fn(async ({ where }: any) => signalsStore.get(where.id) ?? null),
      findFirst: vi.fn(async () => signalsStore.values().next().value ?? null),
    },
    tradingDays: {
      findUnique: vi.fn(async ({ where }: any) => (where.tradingDate === tradingDayRow.tradingDate ? tradingDayRow : null)),
      upsert: vi.fn(async () => tradingDayRow),
      update: vi.fn(async () => tradingDayRow),
    },
    dailyPerformance: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => ({})),
    },
    capitalConfiguration: {
      upsert: vi.fn(async () => ({
        strategyId: 'SENSEX_MOMENTUM_V1',
        allocationMode: 'FIXED_PREMIUM',
        capitalPercentage: '30.00',
        fixedLots: null,
        paperStartingCap: '1000000.00',
        isConfirmed: true,
        lockedForSession: true,
      })),
      findUnique: vi.fn(async () => ({
        strategyId: 'SENSEX_MOMENTUM_V1',
        allocationMode: 'FIXED_PREMIUM',
        capitalPercentage: '30.00',
        fixedLots: null,
        paperStartingCap: '1000000.00',
        isConfirmed: true,
        lockedForSession: true,
      })),
    },
    dailyCapitalSnapshot: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where?.tradingDate_accountSlot) {
          return dailyCapitalSnapshots.get(`${where.tradingDate_accountSlot.tradingDate}_${where.tradingDate_accountSlot.accountSlot}`) ?? null;
        }
        return null;
      }),
      findMany: vi.fn(async () => Array.from(dailyCapitalSnapshots.values())),
      create: vi.fn(async ({ data }: any) => {
        const key = `${data.tradingDate}_${data.accountSlot}`;
        dailyCapitalSnapshots.set(key, data);
        return data;
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const key = `${where.tradingDate_accountSlot.tradingDate}_${where.tradingDate_accountSlot.accountSlot}`;
        const existing = dailyCapitalSnapshots.get(key);
        const row = existing ? { ...existing, ...update } : { ...create };
        dailyCapitalSnapshots.set(key, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const key = `${where.tradingDate_accountSlot.tradingDate}_${where.tradingDate_accountSlot.accountSlot}`;
        const prev = dailyCapitalSnapshots.get(key) ?? {};
        const next = { ...prev, ...data };
        dailyCapitalSnapshots.set(key, next);
        return next;
      }),
    },
    capitalAllocationAudit: {
      create: vi.fn(async ({ data }: any) => {
        capitalAudits.push(data);
        return data;
      }),
    },
    executionLogs: {
      create: vi.fn(async ({ data }: any) => {
        mockAuditLogs.push(data);
        return { id: `log_${mockAuditLogs.length}`, createdAt: new Date() };
      }),
    },
    riskEvents: {
      create: vi.fn(async ({ data }: any) => {
        mockRiskEvents.push(data);
        return { id: `risk_${mockRiskEvents.length}` };
      }),
    },
    brokerCredentials: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    brokerSessions: {
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    $transaction: vi.fn(async (arg: any) => {
      if (typeof arg === 'function') {
        const { prisma } = await import('../src/db/prisma.js');
        return arg(prisma);
      }
      return Promise.all(arg);
    }),
  },
}));

import { CapitalService } from '../src/services/capital/capitalService.js';
import { OrderExecutionEngine } from '../src/services/execution/orderEngine.js';
import { ReconciliationService } from '../src/services/execution/reconciliation.js';
import { SensexStrategyEngine } from '../src/services/strategy/sensexEngine.js';

function makeSlotClient(
  slot: number,
  options: {
    delayMs?: number;
    rejectEntry?: boolean;
    partialQty?: number;
    onInFlightChange?: (delta: number) => void;
    brokerOrders?: any[];
    brokerTrades?: any[];
    brokerPositions?: any[];
  } = {}
): IBrokerClient {
  const placedOrders: any[] = [];
  const ordersBook = options.brokerOrders ?? [];
  const tradesBook = options.brokerTrades ?? [];
  const positionsBook = options.brokerPositions ?? [];
  let seq = 1;

  return {
    quickAuth: vi.fn(),
    getUserDetails: vi.fn(),
    getLimits: vi.fn(),
    searchScrip: vi.fn(),
    getSecurityInfo: vi.fn(),
    getOptionChain: vi.fn(),
    getQuotes: vi.fn(),
    getTPSeries: vi.fn(),
    setAuthMode: vi.fn(),
    placeOrder: vi.fn(async (params: any) => {
      options.onInFlightChange?.(1);
      if (options.delayMs) {
        await new Promise((r) => setTimeout(r, options.delayMs));
      }
      try {
        if (options.rejectEntry && params.trantype === 'B') {
          return { stat: 'Not_Ok', emsg: `Insufficient margin on ACC_${slot}` };
        }
        const norenordno = `ZB_ACC${slot}_${seq++}`;
        const reqQty = Number(params.qty);
        const fillQty =
          params.trantype === 'B' && options.partialQty !== undefined ? options.partialQty : reqQty;
        const fillPrice = params.trantype === 'B' ? '100.00' : params.prc ?? '98.00';

        placedOrders.push({ norenordno, ...params });

        // Populate orderbook / tradebook for immediate verification
        if (params.prctyp === 'SL-LMT') {
          ordersBook.push({
            norenordno,
            status: 'TRIGGER_PENDING',
            fillshares: '0',
            qty: String(reqQty),
            tsym: params.tsym,
            exch: params.exch,
            trantype: params.trantype,
            trgprc: params.trgprc,
            prc: params.prc,
          });
        } else {
          const ordStatus = fillQty === 0 ? 'REJECTED' : fillQty < reqQty ? 'OPEN' : 'COMPLETE';
          ordersBook.push({
            norenordno,
            status: ordStatus,
            fillshares: String(fillQty),
            qty: String(reqQty),
            avgprc: fillPrice,
            tsym: params.tsym,
            exch: params.exch,
            trantype: params.trantype,
            rejreason: fillQty === 0 ? 'Rejected' : undefined,
          });
          if (fillQty > 0) {
            tradesBook.push({
              norenordno,
              flid: `TRD_${norenordno}`,
              flqty: String(fillQty),
              flprc: fillPrice,
              tsym: params.tsym,
              exch: params.exch,
            });
            const prevPos = positionsBook.find((p) => p.tsym === params.tsym);
            const delta = params.trantype === 'B' ? fillQty : -fillQty;
            if (prevPos) {
              prevPos.netqty = String(Number(prevPos.netqty) + delta);
            } else {
              positionsBook.push({
                tsym: params.tsym,
                exch: params.exch,
                netqty: String(delta),
                daybuyqty: params.trantype === 'B' ? String(fillQty) : '0',
                daysellqty: params.trantype === 'S' ? String(fillQty) : '0',
                daybuyavgprc: fillPrice,
                daysellavgprc: fillPrice,
              });
            }
          }
        }
        return { stat: 'Ok', norenordno };
      } finally {
        options.onInFlightChange?.(-1);
      }
    }),
    cancelOrder: vi.fn(async (norenordno: string) => {
      const o = ordersBook.find((x) => x.norenordno === norenordno);
      if (o) o.status = 'CANCELED';
      return { stat: 'Ok', result: norenordno };
    }),
    modifyOrder: vi.fn(async ({ norenordno, trgprc, prc }: any) => {
      const o = ordersBook.find((x) => x.norenordno === norenordno);
      if (o) {
        o.trgprc = trgprc;
        o.prc = prc;
      }
      return { stat: 'Ok', result: norenordno };
    }),
    getOrderBook: vi.fn(async () => ordersBook),
    getSingleOrderHistory: vi.fn(async (norenordno: string) => ordersBook.filter((x) => x.norenordno === norenordno)),
    getTradeBook: vi.fn(async () => tradesBook),
    getPositionBook: vi.fn(async () => positionsBook),
  };
}

function wireAccountSlot(
  manager: ZebuAccountManager,
  slot: 1 | 2 | 3 | 4,
  opts: {
    connected?: boolean;
    enabled?: boolean;
    margin?: string;
    clientId?: string;
    client?: IBrokerClient;
  }
): ZebuAccountService {
  const svc = manager.getAccount(slot);
  const connected = opts.connected ?? true;
  const enabled = opts.enabled ?? true;
  const clientId = opts.clientId ?? `ZUSER${slot}`;
  const session = connected
    ? {
        sessionId: `sess_acc_${slot}`,
        accountSlot: slot,
        clientId,
        accountId: `ACT_${slot}`,
        brokerName: 'ZEBU',
        sessionToken: `TOKEN_SECRET_ACC_${slot}`,
        authMode: 'OAUTH_BEARER' as const,
        enabledExchanges: ['BFO', 'BSE'],
        availableProductTypes: ['M', 'I'],
        availableMargin: new Decimal(opts.margin ?? '200000'),
        connectionStatus: 'CONNECTED' as const,
        authenticatedAt: new Date(),
        lastVerifiedAt: new Date(),
      }
    : null;

  (svc as any).activeSessionCache = session;
  (svc as any).executionEnabled = enabled;
  if (opts.client) {
    (svc as any).client = opts.client;
  }
  vi.spyOn(svc, 'refreshMargin').mockResolvedValue(session?.availableMargin ?? null);
  vi.spyOn(svc, 'getPublicStatus').mockResolvedValue({
    accountSlot: slot,
    accountLabel: `Account ${slot}`,
    executionEnabled: enabled,
    connectionStatus: connected ? 'CONNECTED' : 'DISCONNECTED',
    hasStoredCredentials: true,
    clientIdMasked: `ZU***${slot}`,
    accountId: `AC***${slot}`,
    brokerName: 'ZEBU',
    enabledExchanges: ['BFO', 'BSE'],
    availableProductTypes: ['M', 'I'],
    availableMargin: session ? session.availableMargin!.toFixed(2) : null,
    totpMode: 'SECRET',
    authenticatedAt: connected ? new Date().toISOString() : null,
    lastVerifiedAt: connected ? new Date().toISOString() : null,
    bfoEnabled: connected,
    bseEnabled: connected,
  });

  return svc;
}

const SAMPLE_CONTRACT: VerifiedOptionContract = {
  id: 'ctr_83500ce',
  underlying: 'SENSEX',
  exchange: 'BFO',
  token: '991234',
  tradingSymbol: 'SENSEX26D2483500CE',
  optionType: 'CE',
  strike: 83500,
  expiryDate: '2026-12-24',
  isWeekly: true,
  lotSize: 20,
  freezeQty: 1000,
  tickSize: new Decimal('0.05'),
  isEnabled: true,
  verifiedAt: new Date(),
};

describe('Four Parallel Zebu Accounts Execution Suite', () => {
  beforeEach(() => {
    ordersStore.clear();
    fillsStore.clear();
    positionsStore.clear();
    dailyCapitalSnapshots.clear();
    capitalAudits.length = 0;
    signalsStore.clear();
    mockAuditLogs.length = 0;
    mockRiskEvents.length = 0;
    strategyStateRow = {
      strategyId: 'SENSEX_MOMENTUM_V1',
      status: 'WAITING_FOR_SIGNAL',
      activePositionId: null,
      dailyLocked: false,
      reconciliationRequired: false,
      reconciliationMessage: null,
    };
    signalsStore.set('sig_ce_1', {
      id: 'sig_ce_1',
      tradingDate: TODAY_IST,
      signalType: 'CE',
      accepted: true,
      calculatedAtmStrike: 83500,
      candleCloseSynthetic: '83950.00',
      detectedAt: new Date(),
      selectedContract: SAMPLE_CONTRACT,
    });
  });

  function buildSystem(clients: Record<1 | 2 | 3 | 4, IBrokerClient>, slotOverrides?: Partial<Record<1 | 2 | 3 | 4, { connected?: boolean; enabled?: boolean; margin?: string }>>) {
    const manager = new ZebuAccountManager();
    for (const slot of [1, 2, 3, 4] as const) {
      wireAccountSlot(manager, slot, {
        client: clients[slot],
        ...(slotOverrides?.[slot] ?? {}),
      });
    }

    const marketData: any = {
      on: vi.fn(),
      getMarketStatus: vi.fn(() => ({ connected: true, stale: false })),
      fetchLiveOptionQuote: vi.fn(async () => ({ ltp: new Decimal('100.00'), token: SAMPLE_CONTRACT.token })),
      setActivePositionToken: vi.fn(),
      addActivePositionToken: vi.fn(),
      removeActivePositionToken: vi.fn(),
      instrumentMaster: { getCachedContracts: () => [SAMPLE_CONTRACT] },
      zebuWs: { subscribe: vi.fn(), disconnect: vi.fn() },
    };

    const orderEngine = new OrderExecutionEngine(clients[1], manager);
    const capitalService = new CapitalService(manager);
    const reconciliation = new ReconciliationService(clients[1], manager);
    const calendarService: any = {
      recordEntryExecution: vi.fn(async () => {}),
      recordBreakevenActivated: vi.fn(async () => {}),
      recordTradeClosed: vi.fn(async () => {}),
      recordNoTradeOrBlockedDay: vi.fn(async () => {}),
    };

    const engine = new SensexStrategyEngine(
      manager,
      marketData,
      orderEngine,
      reconciliation,
      capitalService,
      calendarService
    );
    return { manager, marketData, orderEngine, capitalService, reconciliation, calendarService, engine };
  }

  it('dispatches ONE signal concurrently across ALL 4 accounts with isolated credentials, tokens & per-account capital sizing', async () => {
    let currentInFlight = 0;
    let maxConcurrentInFlight = 0;
    const onInFlightChange = (delta: number) => {
      currentInFlight += delta;
      if (currentInFlight > maxConcurrentInFlight) maxConcurrentInFlight = currentInFlight;
    };

    const clients = {
      1: makeSlotClient(1, { delayMs: 25, onInFlightChange }),
      2: makeSlotClient(2, { delayMs: 25, onInFlightChange }),
      3: makeSlotClient(3, { delayMs: 25, onInFlightChange }),
      4: makeSlotClient(4, { delayMs: 25, onInFlightChange }),
    };

    // Different margins per account: 2L, 4L, 6L, 8L -> NOT dividing by 4!
    // At ₹100 premium, 20 lot size (₹2,000/lot), 30% capital:
    // Acc1: 60k -> 30 lots (600 qty); Acc2: 120k -> 60 lots (1200 qty);
    // Acc3: 180k -> 90 lots (1800 qty); Acc4: 240k -> capped by maxQuantityLimit 2000 (100 lots = 2000 qty)
    const { engine, calendarService } = buildSystem(clients, {
      1: { margin: '200000' },
      2: { margin: '400000' },
      3: { margin: '600000' },
      4: { margin: '800000' },
    });

    await engine.executeEntryForSignal('sig_ce_1');

    expect(calendarService.recordNoTradeOrBlockedDay).not.toHaveBeenCalled();
    expect(mockRiskEvents).toEqual([]);

    // Parallel verification: all 4 accounts dispatched BUY concurrently!
    expect(maxConcurrentInFlight).toBeGreaterThanOrEqual(4);

    // Every single account received its own isolated session uid/actid, sessionToken, and broker client call
    expect(clients[1].placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'ZUSER1', actid: 'ACT_1', trantype: 'B', qty: '580' }),
      'TOKEN_SECRET_ACC_1'
    );
    expect(clients[2].placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'ZUSER2', actid: 'ACT_2', trantype: 'B', qty: '1000' }), // freeze-sliced
      'TOKEN_SECRET_ACC_2'
    );
    expect(clients[3].placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'ZUSER3', actid: 'ACT_3', trantype: 'B', qty: '1000' }), // freeze-sliced
      'TOKEN_SECRET_ACC_3'
    );
    expect(clients[4].placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'ZUSER4', actid: 'ACT_4', trantype: 'B', qty: '1000' }), // freeze-sliced
      'TOKEN_SECRET_ACC_4'
    );

    // 4 independent open Positions created (each scaled to its own account margin, NOT divided by 4)
    const openPositions = Array.from(positionsStore.values()).filter((p) => p.isOpen);
    expect(openPositions).toHaveLength(4);
    expect(openPositions.map((p) => p.accountSlot).sort()).toEqual([1, 2, 3, 4]);
    const q1 = openPositions.find((p) => p.accountSlot === 1)!.openQuantity;
    const q2 = openPositions.find((p) => p.accountSlot === 2)!.openQuantity;
    const q3 = openPositions.find((p) => p.accountSlot === 3)!.openQuantity;
    const q4 = openPositions.find((p) => p.accountSlot === 4)!.openQuantity;
    expect(q1).toBe(580);
    expect(q2).toBeGreaterThan(1000);
    expect(q3).toBeGreaterThan(q2);
    expect(q4).toBeGreaterThan(q3);
    expect(q4).toBe(2380);

    // Every account placed its own initial -50% SL order on its own broker client with its own sessionToken
    for (const slot of [1, 2, 3, 4] as const) {
      expect(clients[slot].placeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          uid: `ZUSER${slot}`,
          actid: `ACT_${slot}`,
          trantype: 'S',
          prctyp: 'SL-LMT',
          trgprc: '50.00',
        }),
        `TOKEN_SECRET_ACC_${slot}`
      );
    }

    // Duplicate webhook / signal re-execution must NOT create duplicate BUY orders in any account
    const prevOrderCount = ordersStore.size;
    await engine.executeEntryForSignal('sig_ce_1');
    expect(ordersStore.size).toBe(prevOrderCount);
  });

  it('keeps accounts isolated when Acc 2 partially fills, Acc 3 rejects, and Acc 4 is disconnected', async () => {
    const clients = {
      1: makeSlotClient(1),
      2: makeSlotClient(2, { partialQty: 200 }), // Acc 2 requested 600, only 200 fills!
      3: makeSlotClient(3, { rejectEntry: true }), // Acc 3 broker rejection
      4: makeSlotClient(4),
    };

    const { engine, reconciliation } = buildSystem(clients, {
      1: { margin: '200000' },
      2: { margin: '200000' },
      3: { margin: '200000' },
      4: { connected: false, margin: '200000' },
    });

    await engine.executeEntryForSignal('sig_ce_1');

    // Acc 1 filled completely (600), Acc 2 partially (200), Acc 3 rejected (no position), Acc 4 disconnected (no call)
    expect(clients[4].placeOrder).not.toHaveBeenCalled();

    const pos1 = Array.from(positionsStore.values()).find((p) => p.accountSlot === 1);
    const pos2 = Array.from(positionsStore.values()).find((p) => p.accountSlot === 2);
    const pos3 = Array.from(positionsStore.values()).find((p) => p.accountSlot === 3);

    expect(pos1?.openQuantity).toBe(580);
    expect(pos2?.openQuantity).toBe(200);
    expect(pos3).toBeUndefined();

    // Acc 2's partial BUY order tracks filled=200 & pending=380 independently from Acc 1's filled=580
    const buyAcc1 = Array.from(ordersStore.values()).find((o) => o.accountSlot === 1 && o.purpose === 'ENTRY');
    const buyAcc2 = Array.from(ordersStore.values()).find((o) => o.accountSlot === 2 && o.purpose === 'ENTRY');
    const buyAcc3 = Array.from(ordersStore.values()).find((o) => o.accountSlot === 3 && o.purpose === 'ENTRY');

    expect(buyAcc1?.filledQuantity).toBe(580);
    expect(buyAcc1?.pendingQuantity).toBe(0);
    expect(buyAcc2?.filledQuantity).toBe(200);
    expect(buyAcc2?.pendingQuantity).toBe(380);
    expect(buyAcc3?.status).toBe('REJECTED');

    // Reconciliation must succeed cleanly per-account without false mismatch across Acc 1 (580) vs Acc 2 (200) vs Acc 4 (disconnected)
    const recon = await reconciliation.reconcile(TODAY_IST);
    expect(recon.healthy).toBe(true);
    expect(recon.mismatches).toEqual([]);
    expect(recon.openBrokerPositionsCount).toBe(2);
  });

  it('promotes breakeven (+30%) and exits all open accounts simultaneously in parallel without cross-account leakage', async () => {
    let maxExitConcurrent = 0;
    let activeExitCalls = 0;
    const trackExit = (delta: number) => {
      activeExitCalls += delta;
      if (activeExitCalls > maxExitConcurrent) maxExitConcurrent = activeExitCalls;
    };

    const clients = {
      1: makeSlotClient(1, { delayMs: 25, onInFlightChange: trackExit }),
      2: makeSlotClient(2, { delayMs: 25, onInFlightChange: trackExit }),
      3: makeSlotClient(3, { delayMs: 25, onInFlightChange: trackExit }),
      4: makeSlotClient(4, { delayMs: 25, onInFlightChange: trackExit }),
    };

    const { engine } = buildSystem(clients, {
      1: { margin: '200000' },
      2: { margin: '200000' },
      3: { margin: '200000' },
      4: { margin: '200000' },
    });

    await engine.executeEntryForSignal('sig_ce_1');

    // Reset concurrency counter before checking BE & parallel exits
    maxExitConcurrent = 0;
    activeExitCalls = 0;

    // Option LTP surges +35% (135 >= 130 breakeven trigger) -> all 4 accounts' SL orders move to breakeven (₹100)
    await engine.onActivePositionOptionTick({
      exchange: SAMPLE_CONTRACT.exchange,
      token: SAMPLE_CONTRACT.token,
      ltp: new Decimal('135.00'),
      timestamp: new Date(),
    });

    for (const slot of [1, 2, 3, 4] as const) {
      expect(clients[slot].modifyOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          uid: `ZUSER${slot}`,
          prc: '100.00',
        }),
        `TOKEN_SECRET_ACC_${slot}`
      );
      const pos = Array.from(positionsStore.values()).find((p) => p.accountSlot === slot);
      expect(pos?.breakevenActivated).toBe(true);
      expect(pos?.activeStopLoss).toBe('100.0000');
    }

    // Parallel 15:15 IST / Emergency close cancels resting SL orders & places SELL concurrently across all 4 accounts
    maxExitConcurrent = 0;
    activeExitCalls = 0;
    const closedAll = await engine.closeAllOpenPositions('TIME_EXIT_15_15', new Decimal('132.00'));
    expect(closedAll).toBe(true);
    expect(maxExitConcurrent).toBeGreaterThanOrEqual(4);

    for (const slot of [1, 2, 3, 4] as const) {
      expect(clients[slot].cancelOrder).toHaveBeenCalled();
      expect(clients[slot].placeOrder).toHaveBeenCalledWith(
        expect.objectContaining({ uid: `ZUSER${slot}`, trantype: 'S' }),
        `TOKEN_SECRET_ACC_${slot}`
      );
      const pos = Array.from(positionsStore.values()).find((p) => p.accountSlot === slot);
      expect(pos?.isOpen).toBe(false);
    }
  });

  it('falls back MarketDataSession to Account 2+ seamlessly if Account 1 is disconnected', async () => {
    const clients = {
      1: makeSlotClient(1),
      2: makeSlotClient(2),
      3: makeSlotClient(3),
      4: makeSlotClient(4),
    };
    const { manager } = buildSystem(clients, {
      1: { connected: false },
      2: { connected: true },
      3: { connected: false },
      4: { connected: false },
    });

    const mdSession = manager.getMarketDataSession();
    expect(mdSession?.accountSlot).toBe(2);
    expect(mdSession?.session.clientId).toBe('ZUSER2');

    // Account 1 disconnected still returns Acc 1 (to log independent risk block) + connected Acc 2;
    // when Acc 1 is paused (`executionEnabled = false`), only Acc 2 executes.
    const executableWithAcc1Enabled = await manager.getExecutableAccounts('LIVE_AUTO');
    expect(executableWithAcc1Enabled.map((a) => a.accountSlot)).toEqual([1, 2]);
    await manager.getAccount(1).setExecutionEnabled(false);
    const executableAfterPause = await manager.getExecutableAccounts('LIVE_AUTO');
    expect(executableAfterPause.map((a) => a.accountSlot)).toEqual([2]);
  });

  it('always accepts reduced Zebu live netqty on partial SL or manual partial exit without triggering RECONCILIATION_REQUIRED', async () => {
    const brokerOrders: any[] = [
      { norenordno: 'SL_ACC1_1', exch: 'BFO', tsym: SAMPLE_CONTRACT.tradingSymbol, qty: '580', trantype: 'S', prctyp: 'SL-LMT', status: 'CANCELED', prd: 'M' },
    ];
    const brokerPositions: any[] = [
      { exch: 'BFO', tsym: SAMPLE_CONTRACT.tradingSymbol, netqty: '400', lp: '110.00' },
    ];
    const clients = {
      1: makeSlotClient(1, { brokerOrders, brokerPositions }),
      2: makeSlotClient(2),
      3: makeSlotClient(3),
      4: makeSlotClient(4),
    };
    const { reconciliation } = buildSystem(clients, {
      1: { margin: '200000' },
      2: { connected: false },
      3: { connected: false },
      4: { connected: false },
    });

    positionsStore.set('pos_partial_close_acc1', {
      id: 'pos_partial_close_acc1',
      accountSlot: 1,
      tradingDate: TODAY_IST,
      isOpen: true,
      isSimulated: false,
      exchange: 'BFO',
      token: SAMPLE_CONTRACT.token,
      tradingSymbol: SAMPLE_CONTRACT.tradingSymbol,
      optionType: 'CE',
      strike: 83500,
      expiry: '2026-12-24',
      lotSize: 20,
      lots: 29,
      openQuantity: 580,
      totalEntryQuantity: 580,
      averageEntryPrice: '100.0000',
      initialStopLoss: '50.0000',
      activeStopLoss: '50.0000',
      breakevenTriggerPrice: '130.0000',
      breakevenActivated: false,
    });

    const summary = await reconciliation.reconcile(TODAY_IST);
    expect(summary.healthy).toBe(true);
    expect(summary.mismatches).toEqual([]);
    expect(positionsStore.get('pos_partial_close_acc1')?.openQuantity).toBe(400);
    expect(clients[1].placeOrder).not.toHaveBeenCalled();
  });
});
